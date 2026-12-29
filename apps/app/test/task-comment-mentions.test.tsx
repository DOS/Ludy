// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for TaskCommentComposer @mention autocomplete,
// clipboard image/file paste, keyboard/IME safety, mobile tap targets, and notification routing (#13813).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { notificationTarget } from '../src/lib/notifications.ts';
import {
  filterMentionCandidates,
  findActiveMentionRange,
  insertMentionAtRange,
  mentionInsertLabel,
  normalizeMentionSearch,
  pruneMentionedUserIds,
  resolveMentionDisplayNames,
  splitConfirmedMentions,
} from '../src/lib/task-comment-mentions.ts';

const TASK_ID = '20000000-0000-4000-8000-000000013813';
const PROJECT_ID = '10000000-0000-4000-8000-000000013813';
const COMMENT_ID = '40000000-0000-4000-8000-000000013813';
const ATT_ID = '50000000-0000-4000-8000-000000013813';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const authState = vi.hoisted(() => ({ modules: ['kernel', 'projects', 'notes', 'meetings', 'social'] as string[] }));
const mutationCalls = vi.hoisted(() => [] as Array<{ path: string; variables: Record<string, unknown> }>);

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const key = [...path, args?.input ?? {}];
            return {
              queryKey: key,
              queryFn: () => {
                const cached = queryClientState.current.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.resolve(null);
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async (variables: Record<string, unknown>) => {
              mutationCalls.push({ path: path.join('.'), variables });
              if (path.join('.') === 'tasks.comment') {
                return { commentId: COMMENT_ID };
              }
              return { ok: true };
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: queryClientState.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: authState.modules }) }));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    useParams: () => ({ slug: 'demo-org', id: TASK_ID }),
    useNavigate: () => () => Promise.resolve(),
    useSearch: () => ({}),
    Link: ({
      children,
      to,
      params,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      className?: string;
      'data-testid'?: string;
    }) => {
      const href = Object.entries(params ?? {}).reduce((acc, [k, v]) => acc.replace(`$${k}`, v), to);
      return createElement('a', { href, className, 'data-testid': rest['data-testid'] }, children);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { TaskDetailPage } = await import('../src/routes/tasks.tsx');

function wrap(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
  return (
    <QueryClientProvider client={queryClientState.current}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

const MEMBERS = [
  { userId: 'u-1', displayName: 'Đức Nguyễn', email: 'duc@example.com', role: 'owner' as const },
  { userId: 'u-2', displayName: 'Anh Lê', email: 'anh@example.com', role: 'member' as const },
  { userId: 'u-3', displayName: 'Minh Trần', email: 'minh@example.com', role: 'member' as const },
];

function seedTask(opts: {
  visibility?: 'org' | 'private';
  comments?: Array<Record<string, unknown>>;
  attachments?: Array<Record<string, unknown>>;
} = {}) {
  const qc = queryClientState.current;
  qc.clear();
  qc.setQueryData(['org', 'get', {}], {
    role: 'owner',
    members: MEMBERS,
  });
  qc.setQueryData(['chart', 'get', {}], {
    root: [],
    positions: [],
    agents: [],
    killSwitches: [],
  });
  qc.setQueryData(['tasks', 'get', { id: TASK_ID }], {
    task: {
      id: TASK_ID,
      title: 'Hoàn thiện bình luận',
      kind: 'human',
      status: 'todo',
      description: null,
      assigneePositionId: null,
      parentTaskId: null,
      source: 'human',
      sourceRef: null,
      requestDepth: 0,
      tainted: false,
      createdByType: 'user',
      due: null,
      checklist: [],
      revision: 1,
      fence: '0',
      checkedOut: false,
      createdAt: '2026-12-20T08:00:00.000Z',
    },
    comments: opts.comments ?? [],
    proposal: null,
  });
  qc.setQueryData(['projects', 'taskProjects', { taskIds: [TASK_ID] }], [
    { taskId: TASK_ID, project: { id: PROJECT_ID, name: 'Ludy Core' } },
  ]);
  qc.setQueryData(['projects', 'board', { projectId: PROJECT_ID, includeCancelled: true }], {
    project: {
      id: PROJECT_ID,
      name: 'Ludy Core',
      visibility: opts.visibility ?? 'org',
      ownerUserId: 'u-1',
      githubEnabled: false,
    },
    members: [
      { userId: 'u-1', displayName: 'Đức Nguyễn', email: 'duc@example.com', role: 'owner', onProject: true },
      { userId: 'u-2', displayName: 'Anh Lê', email: 'anh@example.com', role: 'member', onProject: true },
      { userId: 'u-3', displayName: 'Minh Trần', email: 'minh@example.com', role: 'member', onProject: false },
    ],
    tasks: [{ id: TASK_ID, title: 'Hoàn thiện bình luận', taskKey: 'LU-1', issueType: 'task' }],
    customFields: [],
  });
  qc.setQueryData(['projects', 'customFields', 'list', { projectId: PROJECT_ID }], { fields: [] });
  qc.setQueryData(['projects', 'listDependencies', { projectId: PROJECT_ID, taskId: TASK_ID }], { edges: [] });
  qc.setQueryData(['projects', 'task', 'listSubIssues', { projectId: PROJECT_ID, taskId: TASK_ID }], {
    parent: null,
    subIssues: [],
    subIssueCount: 0,
    subIssueDoneCount: 0,
  });
  qc.setQueryData(['projects', 'task', 'attachmentsList', { projectId: PROJECT_ID, taskId: TASK_ID }], {
    projectTaskId: 'pt-1',
    attachments: opts.attachments ?? [],
  });
  qc.setQueryData(['notes', 'panel', { targetType: 'kernel.task', targetId: TASK_ID }], {
    pinned: [],
    latest: [],
    todos: [],
  });
}

describe('task-comment-mentions helpers (#13813)', () => {
  it('normalizes Vietnamese diacritics including đ/Đ', () => {
    expect(normalizeMentionSearch('Đức Nguyễn')).toBe('duc nguyen');
    expect(normalizeMentionSearch('Anh Lê')).toBe('anh le');
  });

  it('detects active @query ranges and ignores emails', () => {
    expect(findActiveMentionRange('@du', 3)).toEqual({ start: 0, end: 3, query: 'du' });
    expect(findActiveMentionRange('Xin chào @an', 12)).toEqual({ start: 9, end: 12, query: 'an' });
    expect(findActiveMentionRange('email test@example.com', 22)).toBeNull();
    expect(findActiveMentionRange('@anh le', 7)).toBeNull();
  });

  it('filters candidates diacritic-insensitively and inserts mention without double spaces', () => {
    expect(filterMentionCandidates(MEMBERS, 'duc').map((m) => m.userId)).toEqual(['u-1']);
    expect(filterMentionCandidates(MEMBERS, 'minh@').map((m) => m.userId)).toEqual(['u-3']);

    const range = findActiveMentionRange('Nhờ @du xem giúp', 7)!;
    expect(insertMentionAtRange('Nhờ @du xem giúp', range, 'Đức Nguyễn')).toEqual({
      nextText: 'Nhờ @Đức Nguyễn xem giúp',
      nextCaret: 15,
    });
  });

  it('prunes removed mentions on token boundaries and resolves display labels', () => {
    const selected = new Map([
      ['u-1', 'Đức Nguyễn'],
      ['u-2', 'Anh Lê'],
      ['u-4', 'An'],
      ['u-5', 'Anh'],
    ]);
    expect(pruneMentionedUserIds('Gửi @Anh Lê xem nhé', selected)).toEqual(['u-2']);
    expect(pruneMentionedUserIds('Gửi @Anh Lê. Xem nhé', selected)).toEqual(['u-2']);
    expect(pruneMentionedUserIds('Gửi @Anh xem nhé', selected)).toEqual(['u-5']);
    expect(resolveMentionDisplayNames(['u-1', 'u-99'], MEMBERS)).toEqual(['Đức Nguyễn']);
  });

  it('disambiguates duplicate display names with email when inserting mentions', () => {
    const dupes = [
      { userId: 'u-a', displayName: 'Anh Lê', email: 'anh1@example.com' },
      { userId: 'u-b', displayName: 'Anh Lê', email: 'anh2@example.com' },
    ];
    expect(mentionInsertLabel(dupes[0]!, dupes)).toBe('Anh Lê (anh1@example.com)');
    expect(mentionInsertLabel(dupes[1]!, dupes)).toBe('Anh Lê (anh2@example.com)');
    expect(mentionInsertLabel(MEMBERS[0]!, MEMBERS)).toBe('Đức Nguyễn');
  });

  it('highlights only confirmed mention names without falsely styling arbitrary @words', () => {
    expect(splitConfirmedMentions('Nhờ @An và @Bình xem giúp', ['An'])).toEqual([
      { text: 'Nhờ ', isMention: false },
      { text: '@An', isMention: true },
      { text: ' và @Bình xem giúp', isMention: false },
    ]);
  });

  it('routes kernel.task_comment_mention notifications directly to the task', () => {
    expect(
      notificationTarget({
        kind: 'kernel.task_comment_mention',
        subjectType: 'kernel.task',
        subjectId: TASK_ID,
        detail: { commentId: COMMENT_ID },
      }),
    ).toEqual({ to: 'task', id: TASK_ID });
  });
});

describe('TaskCommentComposer SSR, i18n parity, and mounted DOM (#13813)', () => {
  const domHarness = createScopedDomHarness();
  const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

  beforeEach(() => {
    mutationCalls.length = 0;
    queryClientState.current.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('keeps full VI/EN parity for tasks.commentComposer with zero em dashes', () => {
    const viObj = viMessages.tasks.commentComposer;
    const enObj = enMessages.tasks.commentComposer;
    expect(Object.keys(viObj).sort()).toEqual(Object.keys(enObj).sort());
    for (const [k, v] of Object.entries(viObj)) {
      expect(v, `vi.tasks.commentComposer.${k}`).not.toContain('\u2014');
      expect(v.trim().length, `vi.tasks.commentComposer.${k}`).toBeGreaterThan(0);
    }
    for (const [k, v] of Object.entries(enObj)) {
      expect(v, `en.tasks.commentComposer.${k}`).not.toContain('\u2014');
      expect(v.trim().length, `en.tasks.commentComposer.${k}`).toBeGreaterThan(0);
    }
  });

  it('renders @mention chips, comment-linked attachments, and >=44px mobile controls', () => {
    seedTask({
      comments: [
        {
          id: COMMENT_ID,
          authorType: 'user',
          authorId: 'u-1',
          body: 'Nhờ @Anh Lê kiểm tra ảnh này',
          tainted: false,
          mentionedUserIds: ['u-2'],
          createdAt: '2026-12-20T09:00:00.000Z',
        },
      ],
      attachments: [
        {
          id: ATT_ID,
          projectId: PROJECT_ID,
          projectTaskId: 'pt-1',
          taskId: TASK_ID,
          uploadedBy: 'u-1',
          filename: 'bao-cao.pdf',
          contentType: 'application/pdf',
          sizeBytes: 2048,
          sha256: 'a'.repeat(64),
          commentId: COMMENT_ID,
          createdAt: '2026-12-20T09:00:00.000Z',
        },
      ],
    });
    const html = renderToStaticMarkup(wrap(<TaskDetailPage />));
    expect(html).toContain('data-testid="task-comment-mention-chip"');
    expect(html).toContain('@Anh Lê');
    expect(html).toContain(`data-testid="task-comment-attachments-${COMMENT_ID}"`);
    expect(html).toContain('bao-cao.pdf');
    expect(html).toContain('data-testid="task-comment-mention-trigger"');
    expect(html).toContain('data-testid="task-comment-attach-button"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('min-h-11');
  });

  it('opens @mention popover, respects private project scope, guards IME Enter, and submits mentionedUserIds', async () => {
    seedTask({ visibility: 'private' });
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrap(<TaskDetailPage />));
    });

    const input = container.querySelector('[data-testid="task-detail-comment-input"]')!;
    expect(input).not.toBeNull();

    // Type '@' -> opens mention popover listing only private project members (u-1, u-2; NOT u-3)
    await act(async () => {
      valueSetter.call(input, '@');
      Object.defineProperty(input, 'selectionStart', { value: 1, configurable: true, writable: true });
      input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="task-comment-mention-popover"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-comment-mention-option-u-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-comment-mention-option-u-2"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-comment-mention-option-u-3"]')).toBeNull();

    // IME composing Enter must NOT accept mention
    await act(async () => {
      input.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        keyCode: 229,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(container.querySelector('[data-testid="task-comment-mention-popover"]')).not.toBeNull();

    // ArrowDown selects u-2 (Anh Lê), Enter inserts @Anh Lê
    await act(async () => {
      input.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true, cancelable: true });
    });
    await act(async () => {
      input.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="task-comment-mention-popover"]')).toBeNull();
    expect(input.value).toBe('@Anh Lê ');

    // Submit sends mentionedUserIds: ['u-2']
    const form = container.querySelector('form')!;
    expect(form).not.toBeNull();
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(mutationCalls[0]).toMatchObject({
      path: 'tasks.comment',
      variables: {
        id: TASK_ID,
        body: '@Anh Lê',
        mentionedUserIds: ['u-2'],
      },
    });
  });

  it('pastes an image from clipboard into pending attachments', async () => {
    seedTask();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrap(<TaskDetailPage />));
    });

    const input = container.querySelector('[data-testid="task-detail-comment-input"]')!;
    const imgFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'image.png', { type: 'image/png' });
    await act(async () => {
      input.dispatchEvent({
        type: 'paste',
        bubbles: true,
        cancelable: true,
        clipboardData: {
          items: [{ kind: 'file', type: 'image/png', getAsFile: () => imgFile }],
          files: [imgFile],
        },
      });
    });

    const pending = container.querySelector('[data-testid="task-comment-pending-attachments"]');
    expect(pending).not.toBeNull();
    expect(pending?.textContent).toContain('anh-chup-');
    expect(pending?.textContent).toContain('.png');
  });
});
