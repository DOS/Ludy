// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM & unit tests for Wave 32D Slice 2 (#10253, Refs #8722):
// - CSS list row content-visibility: auto + @supports not fallback + @media print reset
// - #8722 Req #1: Revision task creation from digest uses projects.portal.feedback.convertToTask (server-enforced tainted: true)
// - #8722 Req #3: Unsent manager reply preservation with overwrite confirmation dialog before prefill
// - #8722 Req #4: Stale portal-switch / org-switch digest discard + retry idempotency key reuse on failure
// - #8722 Req #5: Cause-neutral deterministic badge and 60-item recent-feedback scope hint
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, createElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectPortalFeedbackDigestResult,
  ProjectPortalLinkListResult,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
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

const rpcControls = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  toastCalls: [] as Array<{ message: unknown; kind: string | undefined }>,
  digestQueue: [] as Array<(input: Record<string, unknown>) => Promise<ProjectPortalFeedbackDigestResult>>,
  convertToTaskQueue: [] as Array<(input: Record<string, unknown>) => Promise<{ taskId: string; projectTaskId: string; taskKey: string | null }>>,
  digestCalls: [] as Array<Record<string, unknown>>,
  convertToTaskCalls: [] as Array<Record<string, unknown>>,
  createTaskCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['projects', 'notes'] }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.test',
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['projects', 'notes'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: unknown, kind?: string) => {
    rpcControls.toastCalls.push({ message, kind });
  },
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => rpcControls.currentOrg,
  setCurrentOrg: (slug: string | null) => {
    rpcControls.currentOrg = slug;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcControls.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      mutations: { retry: false },
    },
  });

  const dispatchRpc = async (fullPath: string, input: Record<string, unknown>) => {
    if (fullPath === 'projects.portal.feedback.digest') {
      rpcControls.digestCalls.push(input);
      const next = rpcControls.digestQueue.shift();
      if (next) return next(input);
      throw new Error('unexpected digest call');
    }
    if (fullPath === 'projects.portal.feedback.convertToTask') {
      rpcControls.convertToTaskCalls.push(input);
      const next = rpcControls.convertToTaskQueue.shift();
      if (next) return next(input);
      return {
        taskId: '00000000-0000-4000-8000-000000000999',
        projectTaskId: '00000000-0000-4000-8000-000000000998',
        taskKey: 'LUD-99',
      };
    }
    if (fullPath === 'projects.createTask') {
      rpcControls.createTaskCalls.push(input);
      return { projectId: input.projectId, taskId: 'should-never-be-called' };
    }
    return {};
  };

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string | symbol) => {
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'catch' || prop === 'finally') {
          return undefined;
        }
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') {
          const fullPath = path.join('.');
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (input: Record<string, unknown>) => dispatchRpc(fullPath, input),
          });
        }
        if (prop === 'call') {
          const fullPath = path.join('.');
          return (input: Record<string, unknown>) => dispatchRpc(fullPath, input);
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });

  return {
    client: node([]),
    clientForOrg: () => node([]),
    orpc: node([]),
    queryClient: rpcControls.queryClient,
    getCurrentOrg: () => rpcControls.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      rpcControls.currentOrg = slug;
    },
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000011' }),
  useNavigate: () => () => Promise.resolve(),
  useLocation: () => ({ pathname: '/demo-org/projects/00000000-0000-4000-8000-000000000011', searchStr: '' }),
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) =>
    createElement('a', { href: to ?? '#', ...rest }, children),
}));

vi.mock('@ludy/ui/components/dialog', () => {
  const wrap =
    (tag: 'div' | 'h2' | 'p') =>
    ({ children, closeLabel: _c, variant: _v, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      createElement(tag, rest, children);
  return {
    Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
      open === false ? null : createElement('div', { 'data-mock-dialog': 'true' }, children),
    DialogClose: ({ children, onClick, ...rest }: { children?: ReactNode; onClick?: () => void } & Record<string, unknown>) =>
      createElement('button', { type: 'button', onClick, ...rest }, children),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
    DialogTrigger: wrap('div'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectPortalFeedbackDigestCard } = await import(
  '../src/components/projects/project-portal-feedback-digest-card.tsx'
);
const { ProjectPortalPanelView } = await import('../src/components/project-portal-panel.tsx');

const PROJECT_1 = '00000000-0000-4000-8000-000000000011';
const LINK_1 = '00000000-0000-4000-8000-000000000101';
const LINK_2 = '00000000-0000-4000-8000-000000000102';
const FB_1 = '00000000-0000-4000-8000-000000000601';
const FB_2 = '00000000-0000-4000-8000-000000000602';

const domHarness = createScopedDomHarness(() => {
  rpcControls.currentOrg = 'demo-org';
  rpcControls.toastCalls.length = 0;
  rpcControls.digestQueue.length = 0;
  rpcControls.convertToTaskQueue.length = 0;
  rpcControls.digestCalls.length = 0;
  rpcControls.convertToTaskCalls.length = 0;
  rpcControls.createTaskCalls.length = 0;
});

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function setInputValue(input: FakeDomNode, nextValue: string): void {
  if (input.tagName === 'INPUT' && input.type === '') input.type = 'text';
  fakeValueSetter?.call(input, nextValue);
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  input.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
}

function wrap(locale: 'vi' | 'en', node: ReactNode): ReactNode {
  return (
    <QueryClientProvider client={rpcControls.queryClient}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function makeDigestResult(
  portalLinkId: string,
  overrides: Partial<ProjectPortalFeedbackDigestResult> = {},
): ProjectPortalFeedbackDigestResult {
  return {
    projectId: PROJECT_1,
    portalLinkId,
    summary: `Tổng hợp phản hồi cho cổng ${portalLinkId} trong tối đa 60 mục gần nhất.`,
    counts: {
      total: 2,
      changesRequested: 1,
      approved: 1,
      comment: 0,
      unreplied: 1,
    },
    items: [
      {
        sourceFeedbackId: FB_1,
        portalTaskId: null,
        taskTitle: 'Thiết kế trang chủ',
        verdict: 'changes_requested',
        authorName: 'Anh Tuấn',
        issueSummary: 'Cần phóng to nút đăng ký đầu trang chủ trên điện thoại.',
        suggestedTaskTitle: 'Phóng to nút đăng ký trang chủ trên di động',
        draftReply: 'Chào Anh Tuấn, nhóm sẽ phóng to nút đăng ký và gửi bản cập nhật sớm.',
      },
    ],
    source: 'deterministic',
    fallbackReason: 'budget_exceeded',
    tainted: true,
    ...overrides,
  };
}

function makePortalLinkList(): ProjectPortalLinkListResult {
  return {
    projectId: PROJECT_1,
    canWrite: true,
    canManage: true,
    clientTitleRequiredTaskIds: [],
    links: [
      {
        id: LINK_1,
        projectId: PROJECT_1,
        label: 'Cổng Khách Hàng A',
        brand: null,
        wikiNotebookId: null,
        showPaymentStrip: false,
        paymentBankAccountId: null,
        showRetainerStatement: false,
        allowHandoverCsat: false,
        allowedEmails: [],
        allowClientFeedback: true,
        showDueDate: true,
        state: 'live',
        expiresAt: '2027-01-15T00:00:00.000Z',
        revokedAt: null,
        createdBy: '00000000-0000-4000-8000-000000000099',
        createdByName: 'Minh',
        canManage: true,
        approvalSummary: {
          total: 2,
          approved: 1,
          changesRequested: 1,
          pending: 0,
        },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        tasks: [],
        updates: [],
        feedback: [
          {
            id: FB_1,
            portalLinkId: LINK_1,
            projectId: PROJECT_1,
            portalTaskId: null,
            verdict: 'changes_requested',
            authorName: 'Anh Tuấn',
            body: 'Đổi màu nút đăng ký trên mobile.',
            tainted: true,
            replyBody: null,
            repliedBy: null,
            repliedByName: null,
            repliedAt: null,
            replyCount: 0,
            replyUpdatedAt: null,
            resolutionStatus: 'open',
            resolutionNote: null,
            resolvedBy: null,
            resolvedByName: null,
            resolvedAt: null,
            linkedTaskId: null,
            linkedTaskKey: null,
            createdAt: '2026-12-10T08:00:00.000Z',
          },
          {
            id: FB_2,
            portalLinkId: LINK_1,
            projectId: PROJECT_1,
            portalTaskId: null,
            verdict: 'approved',
            authorName: 'Chị Mai',
            body: 'Bố cục rõ ràng, đồng ý duyệt.',
            tainted: true,
            replyBody: null,
            repliedBy: null,
            repliedByName: null,
            repliedAt: null,
            replyCount: 0,
            replyUpdatedAt: null,
            resolutionStatus: 'open',
            resolutionNote: null,
            resolvedBy: null,
            resolvedByName: null,
            resolvedAt: null,
            linkedTaskId: null,
            linkedTaskKey: null,
            createdAt: '2026-12-10T09:00:00.000Z',
          },
        ],
      },
    ],
  };
}

afterEach(async () => {
  await domHarness.teardownScopedDom();
  rpcControls.queryClient.clear();
});

describe('Wave 32D Slice 2 (#10253, Refs #8722): CSS containment & Portal Digest follow-ups', () => {
  it('defines list row content-visibility: auto with @supports not fallback and print reset in projects-motion.css', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const cssText = readFileSync(resolve(testDir, '../src/styles/projects-motion.css'), 'utf8');
    expect(cssText).toContain('.project-list-row');
    expect(cssText).toContain('content-visibility: auto');
    expect(cssText).toContain('contain-intrinsic-block-size: auto 44px');
    expect(cssText).toContain(".project-list-row[data-density='compact']");
    expect(cssText).toContain('contain-intrinsic-block-size: auto 36px');
    expect(cssText).toContain('@supports not (content-visibility: auto)');
    expect(cssText).toContain('contain: layout style paint');
    expect(cssText).toContain('@media print');
    expect(cssText).toContain('content-visibility: visible');
  });

  it('calls convertToTask with fromDigest, reuses idempotencyKey on retry, and renders cause-neutral badge + 60-item scope hint (#8722 Reqs #1, #4, #5)', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    rpcControls.digestQueue.push(async () => makeDigestResult(LINK_1));

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectPortalFeedbackDigestCard
            projectId={PROJECT_1}
            portalLinkId={LINK_1}
            slug="demo-org"
            canWrite
            canReply
            hasFeedback
            tasks={[] as ProjectTaskCard[]}
            onUseDraftReply={() => true}
          />,
        ),
      );
    });

    const trigger = container.querySelector('[data-testid="portal-feedback-digest-trigger"]')!;
    await act(async () => {
      clickNode(trigger);
      await flushAsync();
    });

    // Req #5: cause-neutral deterministic badge (never "Chế độ không AI" on budget_exceeded) + 60-item scope hint
    const badge = container.querySelector('[data-testid="portal-feedback-digest-source-badge"]')!;
    expect(badge.textContent).toBe(catalog('vi').projects.portal.admin.feedbackDigestBadgeDeterministic);
    expect(badge.textContent).not.toContain('không AI');

    const scopeHint = container.querySelector('[data-testid="portal-feedback-digest-scope-hint"]')!;
    expect(scopeHint.textContent).toBe(catalog('vi').projects.portal.admin.feedbackDigestStatsScopeHint);

    // Req #1 + #4: open revision task confirmation, fail once, retry with SAME idempotencyKey, then edit title -> NEW key
    const openConfirmBtn = container.querySelector(`[data-testid="portal-feedback-digest-create-task-${FB_1}"]`)!;
    await act(async () => {
      clickNode(openConfirmBtn);
    });

    const form = container.querySelector(`[data-testid="portal-feedback-digest-confirm-form-${FB_1}"]`)!;
    rpcControls.convertToTaskQueue.push(async () => {
      throw new Error('temporary network drop');
    });
    rpcControls.convertToTaskQueue.push(async () => {
      throw new Error('second timeout');
    });
    rpcControls.convertToTaskQueue.push(async () => ({
      taskId: '00000000-0000-4000-8000-000000000777',
      projectTaskId: '00000000-0000-4000-8000-000000000778',
      taskKey: 'LUD-77',
    }));

    // Attempt 1 (fails)
    await act(async () => {
      submitForm(form);
      await flushAsync();
    });
    expect(rpcControls.createTaskCalls).toHaveLength(0);
    expect(rpcControls.convertToTaskCalls).toHaveLength(1);
    const firstCall = rpcControls.convertToTaskCalls[0]!;
    expect(firstCall.projectId).toBe(PROJECT_1);
    expect(firstCall.feedbackId).toBe(FB_1);
    expect(firstCall.fromDigest).toBe(true);
    expect(firstCall.digestSummary).toContain('phóng to nút đăng ký');
    const firstKey = String(firstCall.idempotencyKey);
    expect(firstKey.length).toBeGreaterThan(10);

    // Attempt 2: immediate retry with unchanged title -> MUST reuse exact same idempotencyKey
    await act(async () => {
      submitForm(form);
      await flushAsync();
    });
    expect(rpcControls.convertToTaskCalls).toHaveLength(2);
    expect(rpcControls.convertToTaskCalls[1]?.idempotencyKey).toBe(firstKey);

    // Attempt 3: edit title to a distinct payload -> rotates to a fresh idempotencyKey and succeeds
    const titleInput = container.querySelector(`[data-testid="portal-feedback-digest-confirm-title-${FB_1}"]`)!;
    await act(async () => {
      setInputValue(titleInput, 'Cập nhật kích thước nút đăng ký mobile v2');
    });
    await act(async () => {
      submitForm(form);
      await flushAsync();
    });
    expect(rpcControls.convertToTaskCalls).toHaveLength(3);
    const thirdKey = String(rpcControls.convertToTaskCalls[2]?.idempotencyKey);
    expect(thirdKey).not.toBe(firstKey);
    expect(rpcControls.createTaskCalls).toHaveLength(0);
    expect(container.querySelector(`[data-testid="portal-feedback-digest-created-task-${FB_1}"]`)).not.toBeNull();
  });

  it('discards stale digest responses after switching portal links or org/cache epoch (#8722 Req #4)', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const deferredLink1 = createDeferred<ProjectPortalFeedbackDigestResult>();
    const deferredLink2 = createDeferred<ProjectPortalFeedbackDigestResult>();
    rpcControls.digestQueue.push(() => deferredLink1.promise);
    rpcControls.digestQueue.push(() => deferredLink2.promise);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectPortalFeedbackDigestCard
            projectId={PROJECT_1}
            portalLinkId={LINK_1}
            slug="demo-org"
            canWrite
            canReply
            hasFeedback
            tasks={[] as ProjectTaskCard[]}
            onUseDraftReply={() => true}
          />,
        ),
      );
    });

    // Start digest on LINK_1
    await act(async () => {
      clickNode(container.querySelector('[data-testid="portal-feedback-digest-trigger"]')!);
    });

    // Switch to LINK_2 while LINK_1 is still in flight
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectPortalFeedbackDigestCard
            projectId={PROJECT_1}
            portalLinkId={LINK_2}
            slug="demo-org"
            canWrite
            canReply
            hasFeedback
            tasks={[] as ProjectTaskCard[]}
            onUseDraftReply={() => true}
          />,
        ),
      );
    });

    // Resolve LINK_1 late -> MUST be discarded on LINK_2
    await act(async () => {
      deferredLink1.resolve(makeDigestResult(LINK_1));
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="portal-feedback-digest-panel"]')).toBeNull();

    // Now start digest on LINK_2, then switch org/epoch before it resolves -> MUST also be discarded
    await act(async () => {
      clickNode(container.querySelector('[data-testid="portal-feedback-digest-trigger"]')!);
    });
    rpcControls.currentOrg = 'other-org';
    bumpCacheEpoch(rpcControls.queryClient);

    await act(async () => {
      deferredLink2.resolve(makeDigestResult(LINK_2));
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="portal-feedback-digest-panel"]')).toBeNull();
  });

  it('preserves unsent manager reply text and confirms overwrite before prefilling draft reply (#8722 Req #3)', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    rpcControls.digestQueue.push(async () => makeDigestResult(LINK_1));

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectPortalPanelView
            projectId={PROJECT_1}
            projectStatus="active"
            slug="demo-org"
            data={makePortalLinkList()}
            isPending={false}
            error={null}
            tasks={[] as ProjectTaskCard[]}
          />,
        ),
      );
    });

    // Generate digest
    await act(async () => {
      clickNode(container.querySelector('[data-testid="portal-feedback-digest-trigger"]')!);
      await flushAsync();
    });

    const replyInput = container.querySelector(`[data-testid="portal-feedback-reply-input-${FB_1}"]`)!;
    const useReplyBtn = container.querySelector(`[data-testid="portal-feedback-digest-use-reply-${FB_1}"]`)!;

    // 1) Manager has typed unsent text -> clicking "Use draft reply" MUST preserve it and open confirm dialog
    await act(async () => {
      setInputValue(replyInput, 'Em đang chỉnh lại màu nút theo góp ý của anh nhé.');
    });
    expect(replyInput.value).toBe('Em đang chỉnh lại màu nút theo góp ý của anh nhé.');

    await act(async () => {
      clickNode(useReplyBtn);
    });
    expect(container.querySelector('[data-testid="portal-feedback-reply-overwrite-dialog"]')).not.toBeNull();
    expect(replyInput.value).toBe('Em đang chỉnh lại màu nút theo góp ý của anh nhé.');
    expect(rpcControls.toastCalls).toHaveLength(0);

    // 2) Cancel keeps unsent manager draft intact
    await act(async () => {
      clickNode(container.querySelector('[data-testid="portal-feedback-reply-overwrite-cancel"]')!);
    });
    expect(container.querySelector('[data-testid="portal-feedback-reply-overwrite-dialog"]')).toBeNull();
    expect(replyInput.value).toBe('Em đang chỉnh lại màu nút theo góp ý của anh nhé.');
    expect(rpcControls.toastCalls).toHaveLength(0);

    // 3) Confirm replaces the draft with the suggested reply and fires toast
    await act(async () => {
      clickNode(useReplyBtn);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="portal-feedback-reply-overwrite-confirm"]')!);
    });
    expect(container.querySelector('[data-testid="portal-feedback-reply-overwrite-dialog"]')).toBeNull();
    expect(replyInput.value).toBe('Chào Anh Tuấn, nhóm sẽ phóng to nút đăng ký và gửi bản cập nhật sớm.');
    expect(rpcControls.toastCalls).toHaveLength(1);

    // 4) Clear input -> clicking "Use draft reply" when empty prefills immediately without dialog
    await act(async () => {
      setInputValue(replyInput, '');
    });
    await act(async () => {
      clickNode(useReplyBtn);
    });
    expect(container.querySelector('[data-testid="portal-feedback-reply-overwrite-dialog"]')).toBeNull();
    expect(replyInput.value).toBe('Chào Anh Tuấn, nhóm sẽ phóng to nút đăng ký và gửi bản cập nhật sớm.');
    expect(rpcControls.toastCalls).toHaveLength(2);
  });
});
