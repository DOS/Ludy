// SPDX-License-Identifier: AGPL-3.0-only
// Frontend unit, SSR, and mounted FakeDomNode tests for Wave 36D Slice 2 (#11627):
// Mobile-First Voice-to-Task Capture Sheet, Web Speech adapter, Quick Bar & Projects mounting,
// staleness fencing, and deep VI/EN i18n parity.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type ProjectVoiceCaptureResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import {
  createVoiceSpeechSession,
  isVoiceSpeechSupported,
  mapSpeechRecognitionError,
  voiceSpeechLocaleFor,
  type SpeechRecognitionLike,
  type VoiceSpeechState,
} from '../src/lib/voice-speech.ts';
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
  toasts: [] as Array<{ message: string; tone?: string | undefined }>,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    state.toasts.push({ message, tone });
    return 1;
  },
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <>{children}</> : null),
  SheetContent: ({
    children,
    closeLabel: _c,
    ...rest
  }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  SheetHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div {...rest}>{children}</div>
  ),
  SheetTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <h2 {...rest}>{children}</h2>
  ),
  SheetDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <p {...rest}>{children}</p>
  ),
  SheetBody: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div {...rest}>{children}</div>
  ),
  SheetFooter: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div {...rest}>{children}</div>
  ),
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
            queryFn: () =>
              Promise.resolve(state.client.getQueryData([...path, opts?.input ?? null]) ?? null),
            enabled: false,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
      apply: (_t, _thisArg, args: unknown[]) => invoke(path.join('.'), args[0]),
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VoiceTaskCaptureSheet } = await import(
  '../src/components/projects/voice-task-capture-sheet.tsx'
);

const PROJ_1 = '11111111-1111-4111-8111-111111111111';
const LIST_1 = '22222222-2222-4222-8222-222222222222';

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFieldValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}
function clickNode(node: FakeDomNode): void {
  if (node.disabled || node.getAttribute('aria-disabled') === 'true') return;
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (typeof obj !== 'object' || obj === null) return [prefix];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      out.push(...collectLeafKeys(v, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

function collectLeafValues(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (typeof obj !== 'object' || obj === null) return [];
  const out: string[] = [];
  for (const v of Object.values(obj as Record<string, unknown>)) {
    out.push(...collectLeafValues(v));
  }
  return out;
}

describe('Web Speech browser adapter (voice-speech.ts, #11627)', () => {
  it('maps UI locales and error codes cleanly and reports unsupported when unavailable', () => {
    expect(voiceSpeechLocaleFor('vi')).toBe('vi-VN');
    expect(voiceSpeechLocaleFor('vi-VN')).toBe('vi-VN');
    expect(voiceSpeechLocaleFor('en')).toBe('en-US');
    expect(voiceSpeechLocaleFor('en-GB')).toBe('en-US');
    expect(mapSpeechRecognitionError('not-allowed')).toBe('permission_denied');
    expect(mapSpeechRecognitionError('audio-capture')).toBe('permission_denied');
    expect(mapSpeechRecognitionError('no-speech')).toBe('no_speech');
    expect(mapSpeechRecognitionError('network')).toBe('network');
    expect(mapSpeechRecognitionError('unknown-code')).toBe('error');

    const emptyHost = {};
    expect(isVoiceSpeechSupported(emptyHost)).toBe(false);
    const states: VoiceSpeechState[] = [];
    const session = createVoiceSpeechSession({
      lang: 'vi-VN',
      windowRef: emptyHost,
      onStateChange: (s) => states.push(s),
      onTranscript: () => {},
    });
    expect(session.isSupported).toBe(false);
    expect(session.start()).toBe(false);
    expect(states).toEqual(['unsupported']);
  });

  it('streams live interim and final webkitSpeechRecognition transcripts and cleans up on dispose', () => {
    let lastInstance: SpeechRecognitionLike & { started: boolean; aborted: boolean; stopped: boolean } | null = null;
    function FakeRecognition(this: unknown) {
      const instance: SpeechRecognitionLike & { started: boolean; aborted: boolean; stopped: boolean } = {
        lang: '',
        continuous: false,
        interimResults: false,
        maxAlternatives: 1,
        onstart: null,
        onresult: null,
        onerror: null,
        onend: null,
        started: false,
        aborted: false,
        stopped: false,
        start() {
          instance.started = true;
          instance.onstart?.();
        },
        stop() {
          instance.stopped = true;
          instance.onend?.();
        },
        abort() {
          instance.aborted = true;
        },
      };
      lastInstance = instance;
      return instance;
    }

    const host = { webkitSpeechRecognition: FakeRecognition };
    expect(isVoiceSpeechSupported(host)).toBe(true);

    const states: VoiceSpeechState[] = [];
    const transcripts: string[] = [];
    const session = createVoiceSpeechSession({
      lang: 'vi-VN',
      windowRef: host,
      onStateChange: (s) => states.push(s),
      onTranscript: (u) => transcripts.push(u.combinedTranscript),
    });

    expect(session.start('Ghi chú')).toBe(true);
    expect(lastInstance).not.toBeNull();
    expect(lastInstance!.lang).toBe('vi-VN');
    expect(lastInstance!.interimResults).toBe(true);
    expect(states).toContain('listening');

    lastInstance!.onresult?.({
      results: {
        length: 2,
        0: { isFinal: true, length: 1, 0: { transcript: 'gửi báo giá' } },
        1: { isFinal: false, length: 1, 0: { transcript: 'ngày mai' } },
      },
    });
    expect(transcripts[transcripts.length - 1]).toBe('Ghi chú gửi báo giá ngày mai');

    // Error classification
    lastInstance!.onerror?.({ error: 'no-speech' });
    expect(states[states.length - 1]).toBe('no_speech');

    // Dispose aborts and detaches handlers so post-unmount callbacks cannot fire
    session.dispose();
    expect(lastInstance!.aborted).toBe(true);
    expect(lastInstance!.onresult).toBeNull();
    expect(lastInstance!.onerror).toBeNull();
  });
});

describe('VoiceTaskCaptureSheet SSR, DOM, staleness guards, and VI/EN parity (#11627)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.calls.length = 0;
    state.handlers.clear();
    state.toasts.length = 0;
    state.currentOrg = 'org-a';
    state.client.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  function wrap(el: ReactElement, locale: 'vi' | 'en' = 'vi') {
    return (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
          {el}
        </IntlProvider>
      </QueryClientProvider>
    );
  }

  it('renders accessible sheet with >=44px targets and zero auto-spend on mount', () => {
    const html = renderToStaticMarkup(
      wrap(
        <VoiceTaskCaptureSheet
          open={true}
          onOpenChange={() => {}}
          orgSlug="org-a"
          initialProjects={[{ id: PROJ_1, name: 'Gian hàng Q4' }]}
          initialLists={[{ id: LIST_1, name: 'Kế toán' }]}
          timeZoneOverride="Asia/Ho_Chi_Minh"
        />,
      ),
    );

    expect(html).toContain('data-testid="voice-task-capture-sheet"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('data-testid="voice-capture-record-btn"');
    expect(html).toContain('data-testid="voice-capture-vy-btn"');
    expect(html).toContain('data-testid="voice-capture-confirm-btn"');
    expect(state.calls.filter((c) => c.route === 'projects.voiceCapture.structure')).toHaveLength(0);
    expect(state.calls.filter((c) => c.route === 'notes.todos.create')).toHaveLength(0);
    expect(state.calls.filter((c) => c.route === 'projects.createTask')).toHaveLength(0);

    // Pre-seeded initialTranscript populates editable title & checklist immediately on mount
    const seededHtml = renderToStaticMarkup(
      wrap(
        <VoiceTaskCaptureSheet
          open={true}
          onOpenChange={() => {}}
          orgSlug="org-a"
          initialProjects={[{ id: PROJ_1, name: 'Gian hàng Q4' }]}
          initialLists={[{ id: LIST_1, name: 'Kế toán' }]}
          initialTranscript="Gửi báo giá dự án Gian hàng Q4 gấp gồm các bước 1. Kiểm tra vật tư 2. Chốt giá"
          timeZoneOverride="Asia/Ho_Chi_Minh"
        />,
      ),
    );
    expect(seededHtml).toContain('Gửi báo giá');
    expect(seededHtml).toContain('Kiểm tra vật tư');
    expect(seededHtml).toContain('Chốt giá');
  });

  it('parses transcript deterministically, runs @Vy on demand with staleness guard, and creates only on Confirm', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const deferredVy = createDeferred<ProjectVoiceCaptureResult>();
    state.handlers.set('projects.voiceCapture.structure', () => deferredVy.promise);
    state.handlers.set('projects.createTask', async () => ({ projectId: PROJ_1, taskId: 'task-1' }));
    state.handlers.set('notes.todos.create', async () => ({ todoId: 'todo-1', revision: 1 }));

    const createdItems: Array<{ target: string; title: string }> = [];
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        wrap(
          <VoiceTaskCaptureSheet
            open={true}
            onOpenChange={onOpenChange}
            orgSlug="org-a"
            initialProjects={[{ id: PROJ_1, name: 'Gian hàng Q4' }]}
            initialLists={[{ id: LIST_1, name: 'Kế toán' }]}
            timeZoneOverride="Asia/Ho_Chi_Minh"
            onCreated={(c) => createdItems.push(c)}
          />,
        ),
      );
    });

    // Zero AI spend and zero writes on mount
    expect(state.calls).toEqual([]);

    // Paste transcript -> instant deterministic chips & checklist without AI call
    const transcriptEl = container.querySelector('[data-testid="voice-capture-transcript"]')!;
    await act(async () => {
      setFieldValue(
        transcriptEl,
        'Ngày mai 9h gửi báo giá cho khách dự án Gian hàng Q4 gấp gồm các bước 1. Kiểm tra vật tư 2. Chốt đơn giá',
      );
    });
    expect(container.querySelector('[data-testid="voice-chip-priority"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="voice-chip-checklist"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="voice-capture-step-0"]')).not.toBeNull();
    expect(state.calls.filter((c) => c.route === 'projects.voiceCapture.structure')).toHaveLength(0);

    // Tap "Nhờ Vy tách gọn" -> triggers on-demand metered call
    const vyBtn = container.querySelector('[data-testid="voice-capture-vy-btn"]')!;
    await act(async () => {
      clickNode(vyBtn);
    });
    expect(state.calls.filter((c) => c.route === 'projects.voiceCapture.structure')).toHaveLength(1);

    // Bump cache epoch before Vy resolves -> stale response is discarded cleanly
    bumpCacheEpoch(state.client);
    await act(async () => {
      deferredVy.resolve({
        agent: 'gm',
        operation: 'projects.voice_capture',
        locale: 'vi',
        timeZone: 'Asia/Ho_Chi_Minh',
        draft: {
          target: 'project_task',
          projectId: PROJ_1,
          projectName: 'Gian hàng Q4',
          listId: null,
          listName: null,
          title: 'STALE TITLE MUST BE IGNORED',
          description: '',
          dueOn: '2026-12-23',
          dueTime: '09:00',
          todoPriority: 1,
          projectPriority: 'urgent',
          checklist: ['Stale step'],
        },
        notesEnabled: true,
        canCreateTodo: true,
        canCreateProjectTask: true,
        projects: [{ id: PROJ_1, name: 'Gian hàng Q4' }],
        lists: [{ id: LIST_1, name: 'Kế toán' }],
        source: 'ai',
        aiState: 'used',
        tainted: true,
        humanApprovalRequired: true,
      });
      await Promise.resolve();
    });
    const titleInput = container.querySelector('[data-testid="voice-capture-title"]')!;
    expect(titleInput.value).not.toBe('STALE TITLE MUST BE IGNORED');

    // Fresh @Vy structuring applies cleanly
    state.handlers.set('projects.voiceCapture.structure', async () => ({
      agent: 'gm',
      operation: 'projects.voice_capture',
      locale: 'vi',
      timeZone: 'Asia/Ho_Chi_Minh',
      draft: {
        target: 'project_task',
        projectId: PROJ_1,
        projectName: 'Gian hàng Q4',
        listId: null,
        listName: null,
        title: 'Gửi báo giá Gian hàng Q4',
        description: 'Kiểm tra kỹ đơn giá trước khi gửi.',
        dueOn: '2026-12-23',
        dueTime: '09:00',
        todoPriority: 1,
        projectPriority: 'urgent',
        checklist: ['Kiểm tra vật tư', 'Chốt đơn giá'],
      },
      notesEnabled: true,
      canCreateTodo: true,
      canCreateProjectTask: true,
      projects: [{ id: PROJ_1, name: 'Gian hàng Q4' }],
      lists: [{ id: LIST_1, name: 'Kế toán' }],
      source: 'ai',
      aiState: 'used',
      tainted: true,
      humanApprovalRequired: true,
    }));

    await act(async () => {
      clickNode(vyBtn);
      await Promise.resolve();
    });
    expect(titleInput.value).toBe('Gửi báo giá Gian hàng Q4');
    expect(container.querySelector('[data-testid="voice-capture-vy-surface"]')).not.toBeNull();
    // Still zero DB writes before Confirm!
    expect(state.calls.filter((c) => c.route === 'projects.createTask')).toHaveLength(0);

    // Human taps Confirm -> creates project task via projects.createTask
    const confirmBtn = container.querySelector('[data-testid="voice-capture-confirm-btn"]')!;
    await act(async () => {
      clickNode(confirmBtn);
      await Promise.resolve();
    });

    const createCalls = state.calls.filter((c) => c.route === 'projects.createTask');
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]!.input).toMatchObject({
      projectId: PROJ_1,
      title: 'Gửi báo giá Gian hàng Q4',
      priority: 'urgent',
      checklist: [
        { text: 'Kiểm tra vật tư', done: false },
        { text: 'Chốt đơn giá', done: false },
      ],
    });
    expect(createdItems).toHaveLength(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('invalidates in-flight @Vy on transcript edit, preserves user notes on deterministic fallback, and forwards recurrence + tags to notes.todos.create', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const deferredVy = createDeferred<ProjectVoiceCaptureResult>();
    state.handlers.set('projects.voiceCapture.structure', () => deferredVy.promise);
    state.handlers.set('notes.todos.create', async () => ({ todoId: 'todo-recur-1', revision: 1 }));

    await act(async () => {
      root.render(
        wrap(
          <VoiceTaskCaptureSheet
            open={true}
            onOpenChange={() => {}}
            orgSlug="org-a"
            defaultTarget="todo"
            initialProjects={[{ id: PROJ_1, name: 'Gian hàng Q4' }]}
            initialLists={[{ id: LIST_1, name: 'Kế toán' }]}
            timeZoneOverride="Asia/Ho_Chi_Minh"
          />,
        ),
      );
    });

    const transcriptEl = container.querySelector('[data-testid="voice-capture-transcript"]')!;
    const titleInput = container.querySelector('[data-testid="voice-capture-title"]')!;
    const descInput = container.querySelector('[data-testid="voice-capture-description"]')!;
    const vyBtn = container.querySelector('[data-testid="voice-capture-vy-btn"]')!;

    await act(async () => {
      setFieldValue(transcriptEl, 'Gửi báo cáo tuần mỗi thứ hai #baocao');
    });
    expect(container.querySelector('[data-testid="voice-chip-recurrence"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="voice-chip-tag"]')).not.toBeNull();

    // Start @Vy request, then edit transcript mid-flight -> stale response must be ignored
    await act(async () => {
      clickNode(vyBtn);
    });
    await act(async () => {
      setFieldValue(transcriptEl, 'Kiểm tra tồn kho mỗi thứ hai #kho');
    });
    await act(async () => {
      deferredVy.resolve({
        agent: 'gm',
        operation: 'projects.voice_capture',
        locale: 'vi',
        timeZone: 'Asia/Ho_Chi_Minh',
        draft: {
          target: 'todo',
          projectId: null,
          projectName: null,
          listId: null,
          listName: null,
          title: 'STALE MID-EDIT TITLE',
          description: '',
          dueOn: null,
          dueTime: null,
          todoPriority: 4,
          projectPriority: 'none',
          checklist: [],
        },
        notesEnabled: true,
        canCreateTodo: true,
        canCreateProjectTask: true,
        projects: [],
        lists: [],
        source: 'ai',
        aiState: 'used',
        tainted: true,
        humanApprovalRequired: true,
      });
      await Promise.resolve();
    });
    expect(titleInput.value).toBe('Kiểm tra tồn kho');

    // Fresh AI result returning dueOn: null on a recurring transcript must preserve deterministic dueOn + recurrence
    state.handlers.set('projects.voiceCapture.structure', async () => ({
      agent: 'gm',
      operation: 'projects.voice_capture',
      locale: 'vi',
      timeZone: 'Asia/Ho_Chi_Minh',
      draft: {
        target: 'todo',
        projectId: null,
        projectName: null,
        listId: null,
        listName: null,
        title: 'Kiểm tra tồn kho định kỳ',
        description: '',
        dueOn: null,
        dueTime: null,
        todoPriority: 4,
        projectPriority: 'none',
        checklist: [],
      },
      notesEnabled: true,
      canCreateTodo: true,
      canCreateProjectTask: true,
      projects: [],
      lists: [],
      source: 'ai',
      aiState: 'used',
      tainted: true,
      humanApprovalRequired: true,
    }));
    await act(async () => {
      clickNode(vyBtn);
      await Promise.resolve();
    });
    expect(titleInput.value).toBe('Kiểm tra tồn kho định kỳ');
    expect(container.querySelector('[data-testid="voice-chip-recurrence"]')).not.toBeNull();

    // Type manual description, then receive deterministic fallback -> manual notes & title preserved
    await act(async () => {
      setFieldValue(descInput, 'Ghi chú quan trọng của người dùng');
    });
    state.handlers.set('projects.voiceCapture.structure', async () => ({
      agent: 'gm',
      operation: 'projects.voice_capture',
      locale: 'vi',
      timeZone: 'Asia/Ho_Chi_Minh',
      draft: {
        target: 'todo',
        projectId: null,
        projectName: null,
        listId: null,
        listName: null,
        title: 'FALLBACK OVERWRITE SHOULD NOT HAPPEN',
        description: '',
        dueOn: null,
        dueTime: null,
        todoPriority: 4,
        projectPriority: 'none',
        checklist: [],
      },
      notesEnabled: true,
      canCreateTodo: true,
      canCreateProjectTask: true,
      projects: [],
      lists: [],
      source: 'deterministic',
      aiState: 'off',
      fallbackReason: 'off',
      tainted: true,
      humanApprovalRequired: true,
    }));
    await act(async () => {
      clickNode(vyBtn);
      await Promise.resolve();
    });
    expect(titleInput.value).toBe('Kiểm tra tồn kho định kỳ');
    expect(descInput.value).toBe('Ghi chú quan trọng của người dùng');

    // Confirm To-Do -> forwards preserved recurrence, dueOn, and tags to notes.todos.create
    const confirmBtn = container.querySelector('[data-testid="voice-capture-confirm-btn"]')!;
    await act(async () => {
      clickNode(confirmBtn);
      await Promise.resolve();
    });
    const todoCalls = state.calls.filter((c) => c.route === 'notes.todos.create');
    expect(todoCalls).toHaveLength(1);
    expect(todoCalls[0]!.input).toMatchObject({
      title: 'Kiểm tra tồn kho định kỳ',
      details: 'Ghi chú quan trọng của người dùng',
      recurrence: { freq: 'weekly', interval: 1, byWeekday: 1 },
      tags: ['kho'],
    });
    expect((todoCalls[0]!.input as { dueOn: string | null }).dueOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(typeof (todoCalls[0]!.input as { idempotencyKey?: unknown }).idempotencyKey).toBe('string');
  });

  it('ignores no-op language clicks, clears @Vy state and invalidates in-flight @Vy on language switch, and preserves overflow description when @Vy returns empty description', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const longTranscript = `${'Gửi báo giá chi tiết cho khách hàng về gói triển khai phần mềm '.repeat(7)}gấp ngày mai`;
    state.handlers.set('projects.voiceCapture.structure', async () => ({
      agent: 'gm',
      operation: 'projects.voice_capture',
      locale: 'vi',
      timeZone: 'Asia/Ho_Chi_Minh',
      draft: {
        target: 'todo',
        projectId: null,
        projectName: null,
        listId: null,
        listName: null,
        title: 'Gửi báo giá gói triển khai',
        description: '',
        dueOn: '2026-12-23',
        dueTime: null,
        todoPriority: 1,
        projectPriority: 'urgent',
        checklist: [],
      },
      notesEnabled: true,
      canCreateTodo: true,
      canCreateProjectTask: true,
      projects: [],
      lists: [],
      source: 'ai',
      aiState: 'used',
      tainted: true,
      humanApprovalRequired: true,
    }));

    await act(async () => {
      root.render(
        wrap(
          <VoiceTaskCaptureSheet
            open={true}
            onOpenChange={() => {}}
            orgSlug="org-a"
            defaultTarget="todo"
            initialTranscript={longTranscript}
            timeZoneOverride="Asia/Ho_Chi_Minh"
          />,
        ),
      );
    });

    const titleInput = container.querySelector('[data-testid="voice-capture-title"]')!;
    const descInput = container.querySelector('[data-testid="voice-capture-description"]')!;
    const vyBtn = container.querySelector('[data-testid="voice-capture-vy-btn"]')!;
    const langViBtn = container.querySelector('[data-testid="voice-capture-lang-vi"]')!;
    const langEnBtn = container.querySelector('[data-testid="voice-capture-lang-en"]')!;

    // Overflow description seeded from long transcript before @Vy runs
    expect(descInput.value.length).toBeGreaterThan(300);
    const preservedOverflow = descInput.value;

    // Run @Vy returning empty description -> preserves overflow description and updates title
    await act(async () => {
      clickNode(vyBtn);
      await Promise.resolve();
    });
    expect(titleInput.value).toBe('Gửi báo giá gói triển khai');
    expect(descInput.value).toBe(preservedOverflow);
    expect(container.querySelector('[data-testid="voice-capture-vy-surface"]')).not.toBeNull();

    // Tapping already-selected VI is a no-op (keeps @Vy draft and attribution banner intact)
    await act(async () => {
      clickNode(langViBtn);
    });
    expect(titleInput.value).toBe('Gửi báo giá gói triển khai');
    expect(container.querySelector('[data-testid="voice-capture-vy-surface"]')).not.toBeNull();

    // Switching to EN clears @Vy banner and re-parses deterministically
    await act(async () => {
      clickNode(langEnBtn);
    });
    expect(container.querySelector('[data-testid="voice-capture-vy-surface"]')).toBeNull();
    expect(titleInput.value).not.toBe('Gửi báo giá gói triển khai');

    // Switching language mid-flight invalidates pending @Vy response
    const deferredLangVy = createDeferred<ProjectVoiceCaptureResult>();
    state.handlers.set('projects.voiceCapture.structure', () => deferredLangVy.promise);
    await act(async () => {
      clickNode(vyBtn);
    });
    await act(async () => {
      clickNode(langViBtn);
    });
    await act(async () => {
      deferredLangVy.resolve({
        agent: 'gm',
        operation: 'projects.voice_capture',
        locale: 'en',
        timeZone: 'Asia/Ho_Chi_Minh',
        draft: {
          target: 'todo',
          projectId: null,
          projectName: null,
          listId: null,
          listName: null,
          title: 'STALE LANG SWITCH TITLE',
          description: '',
          dueOn: null,
          dueTime: null,
          todoPriority: 4,
          projectPriority: 'none',
          checklist: [],
        },
        notesEnabled: true,
        canCreateTodo: true,
        canCreateProjectTask: true,
        projects: [],
        lists: [],
        source: 'ai',
        aiState: 'used',
        tainted: true,
        humanApprovalRequired: true,
      });
      await Promise.resolve();
    });
    expect(titleInput.value).not.toBe('STALE LANG SWITCH TITLE');
    expect(container.querySelector('[data-testid="voice-capture-vy-surface"]')).toBeNull();
  });

  it('disables @Vy while listening so late onresult after stop() completes before @Vy runs, and reuses idempotencyKey across retries', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let activeRecognition: SpeechRecognitionLike | null = null;
    function DelayedStopRecognition(this: unknown) {
      const instance: SpeechRecognitionLike = {
        lang: '',
        continuous: false,
        interimResults: false,
        maxAlternatives: 1,
        onstart: null,
        onresult: null,
        onerror: null,
        onend: null,
        start() {
          instance.onstart?.();
        },
        stop() {
          // Simulate browser firing a late final result before onend fires
          instance.onresult?.({
            results: {
              length: 1,
              0: { isFinal: true, length: 1, 0: { transcript: 'Gửi hợp đồng gấp ngày mai' } },
            },
          });
          instance.onend?.();
        },
        abort() {
          instance.onend?.();
        },
      };
      activeRecognition = instance;
      return instance;
    }

    const origSpeech = (globalThis as Record<string, unknown>).SpeechRecognition;
    (globalThis as Record<string, unknown>).SpeechRecognition = DelayedStopRecognition;

    let failFirstCreate = true;
    state.handlers.set('projects.voiceCapture.structure', async (input) => ({
      agent: 'gm',
      operation: 'projects.voice_capture',
      locale: 'vi',
      timeZone: 'Asia/Ho_Chi_Minh',
      draft: {
        target: 'todo',
        projectId: null,
        projectName: null,
        listId: null,
        listName: null,
        title: `Structured: ${(input as { transcript: string }).transcript}`,
        description: '',
        dueOn: '2026-12-23',
        dueTime: null,
        todoPriority: 1,
        projectPriority: 'urgent',
        checklist: [],
      },
      notesEnabled: true,
      canCreateTodo: true,
      canCreateProjectTask: true,
      projects: [],
      lists: [],
      source: 'ai',
      aiState: 'used',
      tainted: true,
      humanApprovalRequired: true,
    }));
    state.handlers.set('notes.todos.create', async () => {
      if (failFirstCreate) {
        failFirstCreate = false;
        throw new Error('Network timeout');
      }
      return { todoId: 'todo-retry-1', revision: 1 };
    });

    try {
      await act(async () => {
        root.render(
          wrap(
            <VoiceTaskCaptureSheet
              open={true}
              onOpenChange={() => {}}
              orgSlug="org-a"
              defaultTarget="todo"
              timeZoneOverride="Asia/Ho_Chi_Minh"
            />,
          ),
        );
      });

      const recordBtn = container.querySelector('[data-testid="voice-capture-record-btn"]')!;
      const vyBtn = container.querySelector('[data-testid="voice-capture-vy-btn"]')!;
      const confirmBtn = container.querySelector('[data-testid="voice-capture-confirm-btn"]')!;
      const transcriptEl = container.querySelector('[data-testid="voice-capture-transcript"]')!;
      const titleInput = container.querySelector('[data-testid="voice-capture-title"]')!;
      const descInput = container.querySelector('[data-testid="voice-capture-description"]')!;

      // Start dictation -> both Vy and Confirm buttons are disabled while listening
      await act(async () => {
        clickNode(recordBtn);
      });
      expect(activeRecognition).not.toBeNull();
      expect(vyBtn.getAttribute('disabled')).not.toBeNull();
      expect(confirmBtn.getAttribute('disabled')).not.toBeNull();

      // Stop dictation -> late final result arrives before onend, then Vy button enables with complete text
      await act(async () => {
        clickNode(recordBtn);
      });
      expect(vyBtn.getAttribute('disabled')).toBeNull();

      // Vy fills description on transcript A, then switching to transcript B clears Vy-authored description
      state.handlers.set('projects.voiceCapture.structure', async (input) => ({
        agent: 'gm',
        operation: 'projects.voice_capture',
        locale: 'vi',
        timeZone: 'Asia/Ho_Chi_Minh',
        draft: {
          target: 'todo',
          projectId: null,
          projectName: null,
          listId: null,
          listName: null,
          title: `Structured: ${(input as { transcript: string }).transcript}`,
          description: 'Ghi chú từ Vy cho việc A',
          dueOn: '2026-12-23',
          dueTime: null,
          todoPriority: 1,
          projectPriority: 'urgent',
          checklist: [],
        },
        notesEnabled: true,
        canCreateTodo: true,
        canCreateProjectTask: true,
        projects: [],
        lists: [],
        source: 'ai',
        aiState: 'used',
        tainted: true,
        humanApprovalRequired: true,
      }));
      await act(async () => {
        clickNode(vyBtn);
        await Promise.resolve();
      });
      expect(titleInput.value).toBe('Structured: Gửi hợp đồng gấp ngày mai');
      expect(descInput.value).toBe('Ghi chú từ Vy cho việc A');

      // Entering transcript B clears Vy's old description from A
      await act(async () => {
        setFieldValue(transcriptEl, 'Gọi nhà cung cấp ngày mai');
      });
      expect(descInput.value).toBe('');

      // Confirm fails once, then succeeds on retry reusing the exact same idempotencyKey
      await act(async () => {
        clickNode(confirmBtn);
        await Promise.resolve();
      });
      await act(async () => {
        clickNode(confirmBtn);
        await Promise.resolve();
      });

      const retryCalls = state.calls.filter((c) => c.route === 'notes.todos.create');
      expect(retryCalls).toHaveLength(2);
      expect((retryCalls[0]!.input as { idempotencyKey: string }).idempotencyKey).toBe(
        (retryCalls[1]!.input as { idempotencyKey: string }).idempotencyKey,
      );
    } finally {
      if (origSpeech === undefined) {
        delete (globalThis as Record<string, unknown>).SpeechRecognition;
      } else {
        (globalThis as Record<string, unknown>).SpeechRecognition = origSpeech;
      }
    }
  });

  it('supports pick-project-then-dictate/paste, preserves Vy title on target toggle, and clears all fields on orgSlug switch', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    function InstantRecognition(this: unknown) {
      const instance: SpeechRecognitionLike = {
        lang: '',
        continuous: false,
        interimResults: false,
        maxAlternatives: 1,
        onstart: null,
        onresult: null,
        onerror: null,
        onend: null,
        start() {
          instance.onstart?.();
          instance.onresult?.({
            results: {
              length: 1,
              0: { isFinal: true, length: 1, 0: { transcript: 'Chốt vật tư ngày mai gấp' } },
            },
          });
          instance.onend?.();
        },
        stop() {
          instance.onend?.();
        },
        abort() {
          instance.onend?.();
        },
      };
      return instance;
    }

    const origSpeech = (globalThis as Record<string, unknown>).SpeechRecognition;
    (globalThis as Record<string, unknown>).SpeechRecognition = InstantRecognition;

    state.handlers.set('projects.voiceCapture.structure', async () => ({
      agent: 'gm',
      operation: 'projects.voice_capture',
      locale: 'vi',
      timeZone: 'Asia/Ho_Chi_Minh',
      draft: {
        target: 'project_task',
        projectId: PROJ_1,
        projectName: 'Gian hàng Q4',
        listId: null,
        listName: null,
        title: 'Vy Structured Title',
        description: 'Vy summary note',
        dueOn: '2026-12-23',
        dueTime: null,
        todoPriority: 1,
        projectPriority: 'urgent',
        checklist: ['Bước 1'],
      },
      notesEnabled: true,
      canCreateTodo: true,
      canCreateProjectTask: true,
      projects: [{ id: PROJ_1, name: 'Gian hàng Q4' }],
      lists: [{ id: LIST_1, name: 'Kế toán' }],
      source: 'ai',
      aiState: 'used',
      tainted: true,
      humanApprovalRequired: true,
    }));

    try {
      const renderForOrg = (orgSlug: string) =>
        wrap(
          <VoiceTaskCaptureSheet
            open={true}
            onOpenChange={() => {}}
            orgSlug={orgSlug}
            defaultTarget="project_task"
            initialProjects={[{ id: PROJ_1, name: 'Gian hàng Q4' }]}
            initialLists={[{ id: LIST_1, name: 'Kế toán' }]}
            timeZoneOverride="Asia/Ho_Chi_Minh"
          />,
        );

      await act(async () => {
        root.render(renderForOrg('org-a'));
      });

      const projectSelect = container.querySelector('[data-testid="voice-capture-project-select"]')!;
      const recordBtn = container.querySelector('[data-testid="voice-capture-record-btn"]')!;
      const transcriptEl = container.querySelector('[data-testid="voice-capture-transcript"]')!;
      const titleInput = container.querySelector('[data-testid="voice-capture-title"]')!;

      // 1. Pick project first, then dictate -> project stays selected AND title fills from dictation
      await act(async () => {
        setFieldValue(projectSelect, PROJ_1);
      });
      await act(async () => {
        clickNode(recordBtn);
      });
      expect(projectSelect.value).toBe(PROJ_1);
      expect(titleInput.value).toContain('Chốt vật tư');

      // 2. Paste a new transcript -> chosen project stays selected while title updates
      await act(async () => {
        setFieldValue(transcriptEl, 'Gửi hợp đồng khách hàng ngày mai');
      });
      expect(projectSelect.value).toBe(PROJ_1);
      expect(titleInput.value).toContain('Gửi hợp đồng khách hàng');

      // 3. Run @Vy, then toggle target -> Vy's title is preserved (not replaced by deterministic title)
      const vyBtn = container.querySelector('[data-testid="voice-capture-vy-btn"]')!;
      await act(async () => {
        clickNode(vyBtn);
        await Promise.resolve();
      });
      expect(titleInput.value).toBe('Vy Structured Title');
      const targetTodoBtn = container.querySelector('[data-testid="voice-capture-target-todo"]')!;
      await act(async () => {
        clickNode(targetTodoBtn);
      });
      expect(titleInput.value).toBe('Vy Structured Title');

      // 4. Switch orgSlug while sheet is open -> all org A draft fields wipe cleanly
      await act(async () => {
        root.render(renderForOrg('org-b'));
      });
      expect(transcriptEl.value).toBe('');
      expect(titleInput.value).toBe('');

      // 5. Manually edit title, due date, description, and checklist, then run @Vy -> manual edits stay preserved
      await act(async () => {
        setFieldValue(transcriptEl, 'Gửi báo giá gấp');
      });
      const dueOnInput = container.querySelector('[data-testid="voice-capture-due-on"]')!;
      const descInput = container.querySelector('[data-testid="voice-capture-description"]')!;
      const newStepInput = container.querySelector('[data-testid="voice-capture-new-step"]')!;
      const addStepBtn = container.querySelector('[data-testid="voice-capture-add-step-btn"]')!;
      await act(async () => {
        setFieldValue(titleInput, 'Tiêu đề người dùng tự sửa');
        setFieldValue(dueOnInput, '2026-12-30');
        setFieldValue(descInput, 'Ghi chú người dùng tự nhập');
        setFieldValue(newStepInput, 'Bước người dùng tự thêm');
      });
      await act(async () => {
        clickNode(addStepBtn);
      });
      state.handlers.set('projects.voiceCapture.structure', async () => ({
        agent: 'gm',
        operation: 'projects.voice_capture',
        locale: 'vi',
        timeZone: 'Asia/Ho_Chi_Minh',
        draft: {
          target: 'todo',
          projectId: null,
          projectName: null,
          listId: null,
          listName: null,
          title: 'Vy Title Should Not Overwrite Manual Title',
          description: 'Vy Note Should Not Overwrite Manual Note',
          dueOn: null,
          dueTime: null,
          todoPriority: 1,
          projectPriority: 'urgent',
          checklist: ['Vy Step Should Not Overwrite Manual Step'],
        },
        notesEnabled: true,
        canCreateTodo: true,
        canCreateProjectTask: true,
        projects: [],
        lists: [],
        source: 'ai',
        aiState: 'used',
        tainted: true,
        humanApprovalRequired: true,
      }));
      await act(async () => {
        clickNode(vyBtn);
        await Promise.resolve();
      });
      expect(titleInput.value).toBe('Tiêu đề người dùng tự sửa');
      expect(dueOnInput.value).toBe('2026-12-30');
      expect(descInput.value).toBe('Ghi chú người dùng tự nhập');
      expect(container.querySelector('[data-testid="voice-capture-step-0"]')?.value).toBe(
        'Bước người dùng tự thêm',
      );

      // 6. Editing a field mid-@Vy request preserves that field while still merging untouched AI fields
      const midFieldDeferred = createDeferred<ProjectVoiceCaptureResult>();
      state.handlers.set('projects.voiceCapture.structure', () => midFieldDeferred.promise);
      await act(async () => {
        root.render(renderForOrg('org-c'));
      });
      await act(async () => {
        setFieldValue(transcriptEl, 'Chuẩn bị tài liệu');
      });
      await act(async () => {
        clickNode(vyBtn);
      });
      await act(async () => {
        setFieldValue(descInput, 'Ghi chú gõ giữa chừng');
      });
      await act(async () => {
        midFieldDeferred.resolve({
          agent: 'gm',
          operation: 'projects.voice_capture',
          locale: 'vi',
          timeZone: 'Asia/Ho_Chi_Minh',
          draft: {
            target: 'project_task',
            projectId: PROJ_1,
            projectName: 'Gian hàng Q4',
            listId: null,
            listName: null,
            title: 'Vy Merged Title',
            description: 'Vy Note Should Not Replace User Note',
            dueOn: '2026-12-28',
            dueTime: null,
            todoPriority: 2,
            projectPriority: 'high',
            checklist: ['Vy Step A'],
          },
          notesEnabled: true,
          canCreateTodo: true,
          canCreateProjectTask: true,
          projects: [{ id: PROJ_1, name: 'Gian hàng Q4' }],
          lists: [],
          source: 'ai',
          aiState: 'used',
          tainted: true,
          humanApprovalRequired: true,
        });
        await Promise.resolve();
      });
      expect(titleInput.value).toBe('Vy Merged Title');
      expect(descInput.value).toBe('Ghi chú gõ giữa chừng');

      // 7. Confirming offline shows inline error without locking sheet, preserves draft, and allows closing
      const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: { onLine: false },
      });
      try {
        const confirmBtn = container.querySelector('[data-testid="voice-capture-confirm-btn"]')!;
        await act(async () => {
          clickNode(confirmBtn);
        });
        expect(container.querySelector('[data-testid="voice-capture-submit-error"]')).not.toBeNull();
        expect(titleInput.value).toBe('Vy Merged Title');
        expect(titleInput.getAttribute('disabled')).toBeNull();
      } finally {
        if (origNavDesc) {
          Object.defineProperty(globalThis, 'navigator', origNavDesc);
        } else {
          delete (globalThis as Record<string, unknown>).navigator;
        }
      }
    } finally {
      if (origSpeech === undefined) {
        delete (globalThis as Record<string, unknown>).SpeechRecognition;
      } else {
        (globalThis as Record<string, unknown>).SpeechRecognition = origSpeech;
      }
    }
  });

  it('enforces VI/EN i18n parity, Vy-only {gm} placeholders, zero forbidden words, and route/bar/meter wiring', () => {
    expect(collectLeafKeys(viMessages.projects.voiceCapture)).toEqual(
      collectLeafKeys(en.projects.voiceCapture),
    );
    expect(viMessages.aiMeter.features.projects_voice_capture).toContain('{gm}');
    expect(en.aiMeter.features.projects_voice_capture).toContain('{gm}');
    expect(viMessages.projects.voiceCapture.vyStructureBtn).toContain('{gm}');
    expect(en.projects.voiceCapture.vyStructureBtn).toContain('{gm}');
    expect(viMessages.myWork.mobileQuickBar.voiceCapture.length).toBeGreaterThan(0);
    expect(en.myWork.mobileQuickBar.voiceCapture.length).toBeGreaterThan(0);
    expect(viMessages.commands.projects.voice_capture.context.length).toBeGreaterThan(0);
    expect(en.commands.projects.voice_capture.context.length).toBeGreaterThan(0);

    const allStrings = [
      ...collectLeafValues(viMessages.projects.voiceCapture),
      ...collectLeafValues(en.projects.voiceCapture),
      viMessages.aiMeter.features.projects_voice_capture,
      en.aiMeter.features.projects_voice_capture,
      viMessages.myWork.mobileQuickBar.voiceCapture,
      en.myWork.mobileQuickBar.voiceCapture,
      viMessages.commands.projects.voice_capture.context,
      en.commands.projects.voice_capture.context,
    ];
    for (const text of allStrings) {
      expect(text).not.toMatch(/[\u2013\u2014]/);
      expect(text.normalize('NFC')).not.toMatch(/\bassistant\b|trợ\s*lý/i);
      expect(text).not.toMatch(/\bVy\b/);
      expect(text).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty|\{(?:finance|sales|marketing|analytics)\})/i);
    }

    const agentsSrc = readFileSync(join(import.meta.dirname, '..', 'src/routes/agents.tsx'), 'utf8');
    expect(agentsSrc).toContain("'projects_voice_capture'");

    const quickBarSrc = readFileSync(
      join(import.meta.dirname, '..', 'src/components/projects/teamwork-mobile-quick-bar.tsx'),
      'utf8',
    );
    expect(quickBarSrc).toContain('teamwork-mobile-quick-bar-voice');
    expect(quickBarSrc).toContain('LazyVoiceTaskCaptureSheet');

    const projectsSrc = readFileSync(
      join(import.meta.dirname, '..', 'src/routes/projects.tsx'),
      'utf8',
    );
    expect(projectsSrc).toContain('projects-voice-capture-button');
    expect(projectsSrc).toContain('LazyVoiceTaskCaptureSheet');
  });
});
