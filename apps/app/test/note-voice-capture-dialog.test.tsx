// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37D Slice 3 (#11783): Mounted UI, SSR, staleness fencing, idempotency, accessibility,
// and VI/EN i18n parity tests for NoteVoiceCaptureDialog and Notes toolbar voice trigger.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  NOTE_BODY_MAX,
  type NoteTranscriptProposeResult,
  type NoteVyStatus,
  type NotebookSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import type { SpeechRecognitionLike } from '../src/lib/voice-speech.ts';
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

const NB_ORG_ID = '44444444-4444-4444-8444-444444444444';
const NB_PRIVATE_ID = '55555555-5555-4555-8555-555555555555';
const ACTIVE_NOTE_ID = '66666666-6666-4666-8666-666666666666';
const CREATED_NOTE_ID = '77777777-7777-4777-8777-777777777777';

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  liveOrgSlug: 'org-a' as string | null,
  toasts: [] as Array<{ message: string; tone?: string | undefined }>,
  proposeSpy: vi.fn<(input: Record<string, unknown>, orgSlug: string) => Promise<NoteTranscriptProposeResult>>(),
  noteCreateSpy: vi.fn<(input: Record<string, unknown>, orgSlug: string) => Promise<{ noteId: string; revision: number }>>(),
  noteGetSpy: vi.fn<
    (input: Record<string, unknown>, orgSlug: string) => Promise<{ id: string; revision: number; body: string; tainted?: boolean }>
  >(),
  noteUpdateSpy: vi.fn<(input: Record<string, unknown>, orgSlug: string) => Promise<{ noteId: string; revision: number }>>(),
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `date:${v.slice(0, 10)}`,
    dateTime: (v: string) => v,
    number: (v: number | bigint | string) => String(v),
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    testState.toasts.push({ message, tone });
    return 1;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.client = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        retryOnMount: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
  const makeNode = (path: string[], boundOrg: string): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : [...path, {}],
            queryFn: () =>
              Promise.resolve(
                testState.client.getQueryData(opts && 'input' in opts ? [...path, opts.input] : [...path, {}]) ?? null,
              ),
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        }
        if (path.join('.') === 'notes' && prop === 'proposeFromTranscript') {
          return (input: Record<string, unknown>) => testState.proposeSpy(input, boundOrg);
        }
        if (path.join('.') === 'notes' && prop === 'create') {
          return (input: Record<string, unknown>) => testState.noteCreateSpy(input, boundOrg);
        }
        if (path.join('.') === 'notes' && prop === 'get') {
          return (input: Record<string, unknown>) => testState.noteGetSpy(input, boundOrg);
        }
        if (path.join('.') === 'notes' && prop === 'update') {
          return (input: Record<string, unknown>) => testState.noteUpdateSpy(input, boundOrg);
        }
        return makeNode([...path, prop], boundOrg);
      },
    });
  return {
    orpc: makeNode([], 'org-a'),
    client: makeNode([], 'org-a'),
    clientForOrg: (slug: string) => makeNode([], slug),
    queryClient: testState.client,
    getCurrentOrg: () => testState.liveOrgSlug,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e ?? '')),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const React = await import('react');
  const DialogCtx = React.createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Dialog: ({
      open = false,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) =>
      React.createElement(
        DialogCtx.Provider,
        { value: { open, setOpen: (next: boolean) => onOpenChange?.(next) } },
        children,
      ),
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
    } & Record<string, unknown>) => {
      const { open } = React.useContext(DialogCtx);
      return open ? React.createElement('div', { role: 'dialog', ...rest }, children) : null;
    },
    DialogHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('div', rest, children),
    DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('h2', rest, children),
    DialogDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('p', rest, children),
    DialogFooter: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('div', rest, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  NoteVoiceCaptureDialog,
  buildVoiceNoteDeterministicDraft,
  extractTranscriptDelta,
  formatVoiceNoteMarkdown,
} = await import('../src/components/notes/note-voice-capture-dialog.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFieldValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}
function clickNode(node: FakeDomNode | null): void {
  expect(node).not.toBeNull();
  if (node!.disabled) return;
  node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}
function submitForm(container: FakeDomNode): void {
  const form = container.querySelector('form');
  expect(form).not.toBeNull();
  form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function makeNotebook(overrides: Partial<NotebookSummary> & { id: string; name: string }): NotebookSummary {
  return {
    authorUserId: 'u-1',
    mine: true,
    editable: true,
    visibility: 'org',
    stackName: null,
    pinned: false,
    sortKey: 'a0',
    noteCount: 0,
    revision: 1,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

function seedQueries(opts: { status?: NoteVyStatus; aiOn?: boolean; budgetStop?: boolean } = {}) {
  testState.client.setQueryData(
    ['notes', 'proposeFromTranscriptStatus', {}],
    opts.status ?? { available: true, reason: null, resetOn: null },
  );
  testState.client.setQueryData(['ai', 'meter', { module: 'notes' }], {
    aiOn: opts.aiOn !== false,
    state: opts.budgetStop ? 'stop' : 'ok',
    resetAt: opts.budgetStop ? '2027-01-01T00:00:00.000Z' : null,
  });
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

interface FakeRecognitionInstance extends SpeechRecognitionLike {
  started: boolean;
  stopped: boolean;
  aborted: boolean;
}

function installFakeSpeechRecognition(): { instances: FakeRecognitionInstance[] } {
  const instances: FakeRecognitionInstance[] = [];
  function FakeSpeechRecognition(this: unknown) {
    const inst: FakeRecognitionInstance = {
      lang: '',
      continuous: false,
      interimResults: false,
      maxAlternatives: 1,
      onstart: null,
      onresult: null,
      onerror: null,
      onend: null,
      started: false,
      stopped: false,
      aborted: false,
      start() {
        inst.started = true;
        inst.onstart?.();
      },
      stop() {
        inst.stopped = true;
        inst.onend?.();
      },
      abort() {
        inst.aborted = true;
      },
    };
    instances.push(inst);
    return inst;
  }
  (globalThis.window as unknown as Record<string, unknown>).webkitSpeechRecognition = FakeSpeechRecognition;
  delete (globalThis.window as unknown as Record<string, unknown>).SpeechRecognition;
  return { instances };
}

function clearSpeechRecognition() {
  if (typeof globalThis.window !== 'undefined') {
    delete (globalThis.window as unknown as Record<string, unknown>).SpeechRecognition;
    delete (globalThis.window as unknown as Record<string, unknown>).webkitSpeechRecognition;
  }
}

describe('Deterministic voice-to-note draft helpers (#11783)', () => {
  it('builds 0ms deterministic Vietnamese and English drafts with decisions and action items', () => {
    const viDraft = buildVoiceNoteDeterministicDraft(
      'Chốt phương án gửi báo giá cho khách trước thứ 6.\nCần làm: kiểm tra tồn kho và cập nhật đơn giá.',
      'vi',
      '2026-12-22',
    );
    expect(viDraft.title).toContain('Chốt phương án');
    expect(viDraft.decisions.length).toBeGreaterThanOrEqual(1);
    expect(viDraft.actionItems.length).toBeGreaterThanOrEqual(1);
    expect(viDraft.body).toContain('## Nội dung ghi âm');
    expect(viDraft.body).toContain('## Quyết định');
    expect(viDraft.body).toContain('## Công việc cần làm');
    expect(viDraft.body).not.toContain('\u2014');

    // Long single-line dictation (>300 chars) containing an action word must preserve 100% of dictated text.
    const longTail = 'Chi tiết cuối cùng của đoạn ghi âm dài hơn 300 ký tự không được bị cắt mất.';
    const longSpeech = `Chúng ta cần kiểm tra lại toàn bộ báo giá và tiến độ giao hàng. ${'Ghi chú bổ sung chi tiết thực tế tại công trình. '.repeat(8)}${longTail}`;
    expect(longSpeech.length).toBeGreaterThan(400);
    const longDraft = buildVoiceNoteDeterministicDraft(longSpeech, 'vi', '2026-12-22');
    expect(longDraft.body).toContain(longTail);
    expect(longDraft.body).toContain('## Công việc cần làm');

    const enSimple = buildVoiceNoteDeterministicDraft('Remember to call Minh at 3pm', 'en', '2026-12-22');
    expect(enSimple.title).toBe('Remember to call Minh at 3pm');
    expect(enSimple.body).toBe('Remember to call Minh at 3pm');

    const bounded = formatVoiceNoteMarkdown({
      summary: 'A'.repeat(NOTE_BODY_MAX + 500),
      bullets: [],
      decisions: [],
      actionItems: [],
      rawTranscript: '',
      language: 'en',
      fromAi: true,
    });
    expect(bounded.length).toBeLessThanOrEqual(NOTE_BODY_MAX);

    // extractTranscriptDelta returns tail ONLY on strict trailing append; null on mid-text edits or deletions.
    expect(extractTranscriptDelta('Gửi báo giá.', 'Gửi báo giá. Gọi khách 5h.')).toBe('Gọi khách 5h.');
    expect(extractTranscriptDelta('Gửi bao giá khách.', 'Gửi báo giá khách.')).toBeNull();
    expect(extractTranscriptDelta('Gửi báo giá. Gọi khách.', 'Gửi báo giá.')).toBeNull();
  });
});

describe('NoteVoiceCaptureDialog mounted UI, zero auto-spend, fallback, staleness & save (#11783)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.client.clear();
    testState.liveOrgSlug = 'org-a';
    testState.toasts.length = 0;
    testState.proposeSpy.mockReset();
    testState.noteCreateSpy.mockReset();
    testState.noteGetSpy.mockReset();
    testState.noteUpdateSpy.mockReset();
    seedQueries();
  });

  afterEach(async () => {
    clearSpeechRecognition();
    await domHarness.teardownScopedDom();
  });

  function wrap(el: ReactElement, locale: 'vi' | 'en' = 'vi') {
    return (
      <QueryClientProvider client={testState.client}>
        <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
          {el}
        </IntlProvider>
      </QueryClientProvider>
    );
  }

  async function mount(el: ReactElement, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(wrap(el, locale));
    });
    return { container, root };
  }

  it('incurs ZERO AI spend on mount, streams live vi-VN / en-US Web Speech dictation, and disposes cleanly', async () => {
    domHarness.installScopedDom();
    const { instances } = installFakeSpeechRecognition();
    const onOpenChange = vi.fn();

    const container = new FakeDomNode(1, 'div');
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          <NoteVoiceCaptureDialog
            open
            onOpenChange={onOpenChange}
            slug="org-a"
            notebooks={[makeNotebook({ id: NB_PRIVATE_ID, name: 'Sổ riêng', visibility: 'private' })]}
          />,
          'vi',
        ),
      );
    });

    // Zero auto-spend on mount; zero auto-save.
    expect(testState.proposeSpy).not.toHaveBeenCalled();
    expect(testState.noteCreateSpy).not.toHaveBeenCalled();

    const recordBtn = container.querySelector('[data-testid="note-voice-record-btn"]');
    expect(recordBtn?.disabled).toBe(false);
    await act(async () => {
      clickNode(recordBtn);
    });
    expect(instances).toHaveLength(1);
    expect(instances[0]?.lang).toBe('vi-VN');
    expect(recordBtn?.getAttribute('aria-pressed')).toBe('true');

    // Emit live final + interim dictation results.
    await act(async () => {
      instances[0]?.onresult?.({
        results: {
          length: 2,
          0: { isFinal: true, length: 1, 0: { transcript: 'Chốt giá bán mới cho tháng sau.' } },
          1: { isFinal: false, length: 1, 0: { transcript: 'Gửi bảng giá chiều nay' } },
        },
      });
    });

    const interim = container.querySelector('[data-testid="note-voice-interim"]');
    expect(interim?.textContent).toContain('Gửi bảng giá chiều nay');
    const titleInput = container.querySelector('[data-testid="note-voice-title-input"]');
    expect(titleInput?.value).toContain('Chốt giá bán mới');
    // Still zero AI spend after live dictation.
    expect(testState.proposeSpy).not.toHaveBeenCalled();

    // Stop dictation, switch to en-US, start again.
    await act(async () => {
      clickNode(recordBtn);
    });
    expect(instances[0]?.stopped).toBe(true);

    const enBtn = container.querySelector('[data-testid="note-voice-lang-en"]');
    await act(async () => {
      clickNode(enBtn);
    });
    await act(async () => {
      clickNode(recordBtn);
    });
    expect(instances).toHaveLength(2);
    expect(instances[1]?.lang).toBe('en-US');

    // Closing dialog while listening disposes recognition cleanly.
    await act(async () => {
      root.render(
        wrap(
          <NoteVoiceCaptureDialog
            open={false}
            onOpenChange={onOpenChange}
            slug="org-a"
            notebooks={[]}
          />,
          'vi',
        ),
      );
    });
    expect(instances[1]?.aborted).toBe(true);
    expect(instances[1]?.onresult).toBeNull();
  });

  it('gracefully falls back to manual/paste transcript input when Web Speech API is unavailable', async () => {
    domHarness.installScopedDom();
    clearSpeechRecognition();
    const onSaved = vi.fn();
    testState.noteCreateSpy.mockResolvedValue({ noteId: CREATED_NOTE_ID, revision: 1 });

    const container = new FakeDomNode(1, 'div');
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          <NoteVoiceCaptureDialog
            open
            onOpenChange={vi.fn()}
            slug="org-a"
            notebooks={[]}
            onSaved={onSaved}
          />,
          'vi',
        ),
      );
    });

    const recordBtn = container.querySelector('[data-testid="note-voice-record-btn"]');
    expect(recordBtn?.disabled).toBe(true);
    const status = container.querySelector('[data-testid="note-voice-speech-status"]');
    expect(status?.textContent).toContain('chưa hỗ trợ nhận diện giọng nói');

    const transcriptEl = container.querySelector('[data-testid="note-voice-transcript"]')!;
    await act(async () => {
      setFieldValue(transcriptEl, 'Ghi chú dán thủ công khi không có micro.');
    });

    const titleInput = container.querySelector('[data-testid="note-voice-title-input"]')!;
    expect(titleInput.value).toBe('Ghi chú dán thủ công khi không có micro');

    await act(async () => {
      submitForm(container);
    });

    expect(testState.proposeSpy).not.toHaveBeenCalled();
    expect(testState.noteCreateSpy).toHaveBeenCalledTimes(1);
    const payload = testState.noteCreateSpy.mock.calls[0]?.[0];
    expect(payload?.visibility).toBe('private');
    expect(payload?.tainted).toBe(false);
    expect(typeof payload?.idempotencyKey).toBe('string');
    expect(onSaved).toHaveBeenCalledWith({
      mode: 'create',
      noteId: CREATED_NOTE_ID,
      visibility: 'private',
      notebookId: null,
    });
  });

  it('invokes metered @Vy structuring only on explicit click, wraps output in ProposalSurface, and marks created note tainted', async () => {
    testState.proposeSpy.mockResolvedValue({
      source: 'ai',
      fallbackReason: null,
      proposal: {
        detectedFormat: 'txt',
        title: 'Kế hoạch giao hàng tuần tới',
        summary: 'Thống nhất lịch giao hàng cho khách miền Nam vào thứ sáu.',
        bullets: ['Xác nhận kho Bình Dương trước thứ năm'],
        decisions: ['Chốt giao hàng vào sáng thứ sáu'],
        speakers: [],
        actionItems: [{ title: 'Gửi phiếu xuất kho cho vận chuyển', speaker: null, dueOn: '2026-12-25' }],
      },
    });
    testState.noteCreateSpy.mockResolvedValue({ noteId: CREATED_NOTE_ID, revision: 1 });

    const { container } = await mount(
      <NoteVoiceCaptureDialog open onOpenChange={vi.fn()} slug="org-a" notebooks={[]} />,
      'vi',
    );

    const transcriptEl = container.querySelector('[data-testid="note-voice-transcript"]')!;
    await act(async () => {
      setFieldValue(transcriptEl, 'Chốt giao hàng sáng thứ sáu, cần gửi phiếu xuất kho.');
    });
    expect(testState.proposeSpy).not.toHaveBeenCalled();

    const vyBtn = container.querySelector('[data-testid="note-voice-vy-btn"]');
    expect(vyBtn?.textContent).toContain('Chuẩn hóa bằng Vy');
    await act(async () => {
      clickNode(vyBtn);
    });

    expect(testState.proposeSpy).toHaveBeenCalledTimes(1);
    expect(testState.proposeSpy.mock.calls[0]?.[0]).toMatchObject({
      format: 'txt',
      language: 'vi',
      transcript: 'Chốt giao hàng sáng thứ sáu, cần gửi phiếu xuất kho.',
    });

    const surface = container.querySelector('[data-testid="note-voice-proposal-surface"]');
    expect(surface?.getAttribute('data-source')).toBe('ai');
    const coworkerLabel = container.querySelector('[data-testid="note-voice-coworker-label"]');
    expect(coworkerLabel?.textContent).toBe('Vy');
    expect(container.querySelector('[data-testid="note-voice-title-input"]')?.value).toBe(
      'Kế hoạch giao hàng tuần tới',
    );
    expect(container.querySelector('[data-testid="note-voice-body-input"]')?.value).toContain(
      '- [ ] Gửi phiếu xuất kho cho vận chuyển (2026-12-25)',
    );

    await act(async () => {
      submitForm(container);
    });
    expect(testState.noteCreateSpy).toHaveBeenCalledTimes(1);
    expect(testState.noteCreateSpy.mock.calls[0]?.[0]?.tainted).toBe(true);
  });

  it('blocks @Vy calls cleanly when AI is off/over-budget/forbidden and preserves manual edits on runtime deterministic fallback', async () => {
    seedQueries({ status: { available: false, reason: 'budget', resetOn: '2027-01-01' } });
    const { container, root } = await mount(
      <NoteVoiceCaptureDialog open onOpenChange={vi.fn()} slug="org-a" notebooks={[]} />,
      'vi',
    );

    const transcriptEl = container.querySelector('[data-testid="note-voice-transcript"]')!;
    await act(async () => {
      setFieldValue(transcriptEl, 'Ghi nhanh chi phí vật tư tháng 12.');
    });

    const fallbackBanner = container.querySelector('[data-testid="note-voice-fallback-banner"]');
    expect(fallbackBanner?.textContent).toContain('date:2027-01-01');
    const vyBtn = container.querySelector('[data-testid="note-voice-vy-btn"]');
    expect(vyBtn?.getAttribute('aria-disabled')).toBe('true');

    await act(async () => {
      clickNode(vyBtn);
    });
    expect(testState.proposeSpy).not.toHaveBeenCalled();

    // Now simulate status available, but runtime returns deterministic fallback (paused) -> manual edits stay intact.
    seedQueries({ status: { available: true, reason: null, resetOn: null } });
    testState.proposeSpy.mockResolvedValue({
      source: 'deterministic',
      fallbackReason: 'paused',
      proposal: {
        detectedFormat: 'txt',
        title: 'Server fallback title that should NOT overwrite manual edit',
        summary: 'Server summary',
        bullets: [],
        decisions: [],
        speakers: [],
        actionItems: [],
      },
    });

    await act(async () => {
      root.render(wrap(<NoteVoiceCaptureDialog open onOpenChange={vi.fn()} slug="org-a" notebooks={[]} />, 'vi'));
    });

    const titleInput = container.querySelector('[data-testid="note-voice-title-input"]')!;
    await act(async () => {
      setFieldValue(titleInput, 'Tiêu đề người dùng tự sửa');
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-vy-btn"]'));
    });

    expect(testState.proposeSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="note-voice-title-input"]')?.value).toBe('Tiêu đề người dùng tự sửa');
    expect(container.querySelector('[data-testid="note-voice-fallback-banner"]')?.textContent).toContain('tạm dừng');
  });

  it('discards stale in-flight @Vy responses after org switch or cache epoch bump', async () => {
    const deferred = createDeferred<NoteTranscriptProposeResult>();
    testState.proposeSpy.mockReturnValue(deferred.promise);

    const { container, root } = await mount(
      <NoteVoiceCaptureDialog open onOpenChange={vi.fn()} slug="org-a" notebooks={[]} />,
      'vi',
    );

    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="note-voice-transcript"]')!, 'Bí mật tổ chức A');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-vy-btn"]'));
    });
    expect(testState.proposeSpy).toHaveBeenCalledTimes(1);

    // Switch org to org-b and bump cache epoch before the in-flight call resolves.
    testState.liveOrgSlug = 'org-b';
    bumpCacheEpoch(testState.client);
    await act(async () => {
      root.render(wrap(<NoteVoiceCaptureDialog open onOpenChange={vi.fn()} slug="org-b" notebooks={[]} />, 'vi'));
    });

    await act(async () => {
      deferred.resolve({
        source: 'ai',
        fallbackReason: null,
        proposal: {
          detectedFormat: 'txt',
          title: 'LEAKED FROM ORG A',
          summary: 'Secret org A summary',
          bullets: [],
          decisions: [],
          speakers: [],
          actionItems: [],
        },
      });
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="note-voice-title-input"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="note-voice-body-input"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="note-voice-proposal-surface"]')?.getAttribute('data-source')).toBe(
      'deterministic',
    );
  });

  it('reuses stable idempotencyKey across retries, enforces visibility/notebook scoping, and supports appending to active note', async () => {
    const notebooks = [
      makeNotebook({ id: NB_PRIVATE_ID, name: 'Sổ riêng tư', visibility: 'private', mine: true }),
      makeNotebook({ id: NB_ORG_ID, name: 'Sổ công ty', visibility: 'org', mine: true }),
    ];

    testState.noteCreateSpy
      .mockRejectedValueOnce(new Error('Network hiccup'))
      .mockResolvedValueOnce({ noteId: CREATED_NOTE_ID, revision: 1 });

    const onSaved = vi.fn();
    const { container, root } = await mount(
      <NoteVoiceCaptureDialog
        open
        onOpenChange={vi.fn()}
        slug="org-a"
        notebooks={notebooks}
        defaultNotebookId={NB_PRIVATE_ID}
        activeNote={{
          id: ACTIVE_NOTE_ID,
          title: 'Sổ tay cuộc họp tuần',
          revision: 3,
          body: 'Nội dung cũ của ghi chú',
          editable: true,
        }}
        onSaved={onSaved}
      />,
      'vi',
    );

    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="note-voice-transcript"]')!, 'Cập nhật lịch họp tuần tới.');
    });

    // Switching visibility to org clears the private notebook with a clear status warning.
    const visSelect = container.querySelector('[data-testid="note-voice-visibility-select"]')!;
    await act(async () => {
      setFieldValue(visSelect, 'org');
    });
    expect(container.querySelector('[data-testid="note-voice-notebook-warning"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-voice-notebook-select"]')?.value).toBe('');

    // First submit fails; retry reuses the exact same idempotencyKey.
    await act(async () => {
      submitForm(container);
    });
    expect(testState.noteCreateSpy).toHaveBeenCalledTimes(1);
    const firstKey = testState.noteCreateSpy.mock.calls[0]?.[0]?.idempotencyKey;
    expect(typeof firstKey).toBe('string');

    await act(async () => {
      submitForm(container);
    });
    expect(testState.noteCreateSpy).toHaveBeenCalledTimes(2);
    expect(testState.noteCreateSpy.mock.calls[1]?.[0]?.idempotencyKey).toBe(firstKey);
    expect(testState.noteCreateSpy.mock.calls[1]?.[0]?.visibility).toBe('org');

    // Re-open in append mode to append into the active note cleanly via notes.get + notes.update.
    const beforeAppend = vi.fn(async () => undefined);
    testState.noteGetSpy.mockResolvedValue({
      id: ACTIVE_NOTE_ID,
      revision: 4,
      body: 'Nội dung mới nhất từ máy chủ',
    });
    testState.noteUpdateSpy.mockResolvedValue({ noteId: ACTIVE_NOTE_ID, revision: 5 });

    await act(async () => {
      root.render(
        wrap(
          <NoteVoiceCaptureDialog
            open={false}
            onOpenChange={vi.fn()}
            slug="org-a"
            notebooks={notebooks}
            activeNote={{
              id: ACTIVE_NOTE_ID,
              title: 'Sổ tay cuộc họp tuần',
              revision: 4,
              body: 'Nội dung mới nhất từ máy chủ',
              editable: true,
            }}
            beforeAppend={beforeAppend}
            onSaved={onSaved}
          />,
          'vi',
        ),
      );
    });
    await act(async () => {
      root.render(
        wrap(
          <NoteVoiceCaptureDialog
            open
            onOpenChange={vi.fn()}
            slug="org-a"
            notebooks={notebooks}
            activeNote={{
              id: ACTIVE_NOTE_ID,
              title: 'Sổ tay cuộc họp tuần',
              revision: 4,
              body: 'Nội dung mới nhất từ máy chủ',
              editable: true,
            }}
            beforeAppend={beforeAppend}
            onSaved={onSaved}
          />,
          'vi',
        ),
      );
    });

    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="note-voice-transcript"]')!, 'Bổ sung ý kiến khách hàng.');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-mode-append"]'));
    });
    expect(container.querySelector('[data-testid="note-voice-append-target"]')?.textContent).toContain(
      'Sổ tay cuộc họp tuần',
    );

    await act(async () => {
      submitForm(container);
    });

    expect(beforeAppend).toHaveBeenCalledTimes(1);
    expect(testState.noteGetSpy).toHaveBeenCalledWith({ noteId: ACTIVE_NOTE_ID }, 'org-a');
    expect(testState.noteUpdateSpy).toHaveBeenCalledTimes(1);
    const updatePayload = testState.noteUpdateSpy.mock.calls[0]?.[0];
    expect(updatePayload?.noteId).toBe(ACTIVE_NOTE_ID);
    expect(updatePayload?.revision).toBe(4);
    expect(String(updatePayload?.body)).toContain('Nội dung mới nhất từ máy chủ');
    expect(String(updatePayload?.body)).toContain('Bổ sung ý kiến khách hàng.');
    expect(onSaved).toHaveBeenLastCalledWith({
      mode: 'append',
      noteId: ACTIVE_NOTE_ID,
      visibility: 'private',
      notebookId: null,
    });
  });

  it('preserves AI taint after editing an @Vy draft + modifying transcript and disables Append mode for AI drafts', async () => {
    testState.proposeSpy.mockResolvedValue({
      source: 'ai',
      fallbackReason: null,
      proposal: {
        detectedFormat: 'txt',
        title: 'Bản đề xuất từ Vy',
        summary: 'Tóm tắt do AI tạo.',
        bullets: ['Ý chính 1'],
        decisions: [],
        speakers: [],
        actionItems: [],
      },
    });
    testState.noteCreateSpy.mockResolvedValue({ noteId: CREATED_NOTE_ID, revision: 1 });

    const { container } = await mount(
      <NoteVoiceCaptureDialog
        open
        onOpenChange={vi.fn()}
        slug="org-a"
        notebooks={[]}
        activeNote={{
          id: ACTIVE_NOTE_ID,
          title: 'Ghi chú hiện tại',
          revision: 2,
          body: 'Nội dung gốc',
          editable: true,
        }}
      />,
      'vi',
    );

    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="note-voice-transcript"]')!, 'Bản ghi gốc ban đầu.');
    });
    // Start in append mode before structuring with @Vy.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-mode-append"]'));
    });
    expect(container.querySelector('[data-testid="note-voice-mode-append"]')?.getAttribute('aria-pressed')).toBe('true');

    // Run @Vy structuring: append mode must disable and switch back to create to preserve AI taint.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-vy-btn"]'));
    });
    expect(container.querySelector('[data-testid="note-voice-mode-append"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="note-voice-mode-create"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="note-voice-append-ai-notice"]')).not.toBeNull();

    // Clearing title after @Vy structuring and changing transcript must STILL keep AI provenance and show sync banner.
    const titleEl = container.querySelector('[data-testid="note-voice-title-input"]')!;
    const bodyEl = container.querySelector('[data-testid="note-voice-body-input"]')!;
    const savedTitle = titleEl.value;
    const savedAiBody = bodyEl.value;
    await act(async () => {
      setFieldValue(titleEl, 'Tạm sửa');
    });
    await act(async () => {
      setFieldValue(titleEl, '');
    });
    await act(async () => {
      setFieldValue(
        container.querySelector('[data-testid="note-voice-transcript"]')!,
        'Bản ghi gốc ban đầu. Thêm câu kiểm tra.',
      );
    });
    expect(container.querySelector('[data-testid="note-voice-proposal-surface"]')?.getAttribute('data-source')).toBe(
      'ai',
    );
    expect(container.querySelector('[data-testid="note-voice-mode-append"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="note-voice-sync-banner"]')).not.toBeNull();
    expect(bodyEl.value).toBe(savedAiBody);

    // Restoring title and cutting/pasting back both AI fields must NOT clear AI provenance or re-enable Append.
    await act(async () => {
      setFieldValue(titleEl, '');
      setFieldValue(bodyEl, '');
    });
    await act(async () => {
      setFieldValue(titleEl, savedTitle);
      setFieldValue(bodyEl, savedAiBody);
    });
    expect(container.querySelector('[data-testid="note-voice-proposal-surface"]')?.getAttribute('data-source')).toBe(
      'ai',
    );
    expect(container.querySelector('[data-testid="note-voice-mode-append"]')?.disabled).toBe(true);

    // Edit 1 character in the AI-populated body, then tweak the transcript -> AI taint must NOT be stripped.
    await act(async () => {
      setFieldValue(bodyEl, `${bodyEl.value}!`);
    });
    await act(async () => {
      setFieldValue(
        container.querySelector('[data-testid="note-voice-transcript"]')!,
        'Bản ghi gốc ban đầu. Thêm câu mới.',
      );
    });

    expect(container.querySelector('[data-testid="note-voice-proposal-surface"]')?.getAttribute('data-source')).toBe(
      'ai',
    );
    expect(container.querySelector('[data-testid="note-voice-sync-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-voice-save-btn"]')?.disabled).toBe(true);

    // Choose "Keep my edits" (still retains edited AI body) and save -> must create with tainted: true, never update.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-sync-keep-btn"]'));
    });
    expect(container.querySelector('[data-testid="note-voice-save-btn"]')?.disabled).toBe(false);

    await act(async () => {
      submitForm(container);
    });
    expect(testState.noteUpdateSpy).not.toHaveBeenCalled();
    expect(testState.noteCreateSpy).toHaveBeenCalledTimes(1);
    expect(testState.noteCreateSpy.mock.calls[0]?.[0]?.tainted).toBe(true);
  });

  it('prevents silent speech loss on dictate -> edit body -> resume dictation -> sync append -> save', async () => {
    domHarness.installScopedDom();
    const { instances } = installFakeSpeechRecognition();
    testState.noteCreateSpy.mockResolvedValue({ noteId: CREATED_NOTE_ID, revision: 1 });

    const container = new FakeDomNode(1, 'div');
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrap(<NoteVoiceCaptureDialog open onOpenChange={vi.fn()} slug="org-a" notebooks={[]} />, 'vi'));
    });

    const recordBtn = container.querySelector('[data-testid="note-voice-record-btn"]');
    // 1. Dictate first sentence
    await act(async () => {
      clickNode(recordBtn);
    });
    await act(async () => {
      instances[0]?.onresult?.({
        results: { length: 1, 0: { isFinal: true, length: 1, 0: { transcript: 'Gửi bao giá khách.' } } },
      });
    });
    // 2. Stop and fix typo in body
    await act(async () => {
      clickNode(recordBtn);
    });
    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="note-voice-body-input"]')!, 'Gửi báo giá khách.');
    });
    // 3. Resume dictation with a second sentence
    await act(async () => {
      clickNode(recordBtn);
    });
    await act(async () => {
      instances[1]?.onresult?.({
        results: { length: 1, 0: { isFinal: true, length: 1, 0: { transcript: 'Gọi xác nhận lúc 5 giờ.' } } },
      });
    });
    await act(async () => {
      clickNode(recordBtn);
    });

    // Save is blocked with a clear sync banner until user chooses how to merge new speech.
    expect(container.querySelector('[data-testid="note-voice-sync-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-voice-save-btn"]')?.disabled).toBe(true);

    // Typing another character in body while the banner is showing must NOT dismiss the banner or lose new speech.
    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="note-voice-body-input"]')!, 'Gửi báo giá khách hàng.');
    });
    expect(container.querySelector('[data-testid="note-voice-sync-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-voice-save-btn"]')?.disabled).toBe(true);

    // Append new speech into the manually corrected body and save.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-sync-append-btn"]'));
    });
    expect(container.querySelector('[data-testid="note-voice-sync-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="note-voice-body-input"]')?.value).toContain('Gửi báo giá khách hàng.');
    expect(container.querySelector('[data-testid="note-voice-body-input"]')?.value).toContain(
      'Gọi xác nhận lúc 5 giờ.',
    );

    await act(async () => {
      submitForm(container);
    });
    expect(testState.noteCreateSpy).toHaveBeenCalledTimes(1);
    const savedBody = String(testState.noteCreateSpy.mock.calls[0]?.[0]?.body);
    expect(savedBody).toContain('Gửi báo giá khách hàng.');
    expect(savedBody).toContain('Gọi xác nhận lúc 5 giờ.');
  });

  it('avoids duplicating an appended section when retrying after a dropped update response (even with concurrent edits)', async () => {
    const expectedCombined = 'Nội dung cũ (đã thêm ghi chú từ tab khác)\n\n---\n\n## Ghi chú bổ sung\n\nGhi chú bổ sung.';
    testState.noteGetSpy
      .mockResolvedValueOnce({ id: ACTIVE_NOTE_ID, revision: 3, body: 'Nội dung cũ' })
      .mockResolvedValueOnce({ id: ACTIVE_NOTE_ID, revision: 5, body: expectedCombined });
    testState.noteUpdateSpy.mockRejectedValueOnce(new Error('Dropped response after commit'));

    const onSaved = vi.fn();
    const { container } = await mount(
      <NoteVoiceCaptureDialog
        open
        onOpenChange={vi.fn()}
        slug="org-a"
        notebooks={[]}
        activeNote={{
          id: ACTIVE_NOTE_ID,
          title: 'Ghi chú đang mở',
          revision: 3,
          body: 'Nội dung cũ',
          editable: true,
        }}
        onSaved={onSaved}
      />,
      'vi',
    );

    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="note-voice-transcript"]')!, 'Ghi chú bổ sung.');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-mode-append"]'));
    });

    // First attempt calls notes.update and gets a dropped-response error.
    await act(async () => {
      submitForm(container);
    });
    expect(testState.noteUpdateSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="note-voice-save-error"]')).not.toBeNull();

    // Retry sees latest server body already matches combinedBody at revision 5 -> succeeds without a 2nd update.
    await act(async () => {
      submitForm(container);
    });
    expect(testState.noteGetSpy).toHaveBeenCalledTimes(2);
    expect(testState.noteUpdateSpy).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith({
      mode: 'append',
      noteId: ACTIVE_NOTE_ID,
      visibility: 'private',
      notebookId: null,
    });
  });

  it('does not falsely skip retry when note already contained identical chunk text before a concurrent non-body revision bump', async () => {
    const preExisting = '## Ghi chú bổ sung\n\nGhi chú bổ sung.';
    testState.noteGetSpy
      .mockResolvedValueOnce({ id: ACTIVE_NOTE_ID, revision: 3, body: preExisting })
      .mockResolvedValueOnce({ id: ACTIVE_NOTE_ID, revision: 4, body: preExisting });
    testState.noteUpdateSpy
      .mockRejectedValueOnce(new Error('NOTE_REVISION_CONFLICT'))
      .mockResolvedValueOnce({ noteId: ACTIVE_NOTE_ID, revision: 5 });

    const { container } = await mount(
      <NoteVoiceCaptureDialog
        open
        onOpenChange={vi.fn()}
        slug="org-a"
        notebooks={[]}
        activeNote={{
          id: ACTIVE_NOTE_ID,
          title: 'Ghi chú đang mở',
          revision: 3,
          body: preExisting,
          editable: true,
        }}
      />,
      'vi',
    );

    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="note-voice-transcript"]')!, 'Ghi chú bổ sung.');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-mode-append"]'));
    });

    // First attempt conflicts (e.g. another tab updated a tag, bumping rev 3 -> 4 without adding a 2nd chunk).
    await act(async () => {
      submitForm(container);
    });
    expect(testState.noteUpdateSpy).toHaveBeenCalledTimes(1);

    // Retry sees chunk count stayed 1 (not > baseChunkOccurrences=1), so it MUST call notes.update again at rev 4.
    await act(async () => {
      submitForm(container);
    });
    expect(testState.noteUpdateSpy).toHaveBeenCalledTimes(2);
    expect(testState.noteUpdateSpy.mock.calls[1]?.[0]?.revision).toBe(4);
  });

  it('hides sync-append on mid-text corrections or deletions, blocks Append on tainted active notes, and confirms before discarding unsaved drafts', async () => {
    const onOpenChange = vi.fn();
    const { container } = await mount(
      <NoteVoiceCaptureDialog
        open
        onOpenChange={onOpenChange}
        slug="org-a"
        notebooks={[]}
        activeNote={{
          id: ACTIVE_NOTE_ID,
          title: 'Ghi chú có nội dung AI',
          revision: 3,
          body: 'Nội dung AI',
          editable: true,
          tainted: true,
        }}
      />,
      'vi',
    );

    // Tainted active note disables Append mode up front with a clear notice.
    expect(container.querySelector('[data-testid="note-voice-mode-append"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="note-voice-append-ai-notice"]')).not.toBeNull();

    // Enter transcript, hand-edit body, then apply a mid-text correction -> sync-append button must NOT be offered.
    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="note-voice-transcript"]')!, 'Gửi bao giá khách. Gọi khách.');
    });
    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="note-voice-body-input"]')!, 'Bản nháp đã sửa tay.');
    });
    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="note-voice-transcript"]')!, 'Gửi báo giá khách. Gọi khách.');
    });
    expect(container.querySelector('[data-testid="note-voice-sync-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-voice-sync-append-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="note-voice-sync-replace-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-voice-sync-keep-btn"]')).not.toBeNull();

    // Trailing deletion also hides sync-append.
    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="note-voice-transcript"]')!, 'Gửi bao giá khách.');
    });
    expect(container.querySelector('[data-testid="note-voice-sync-append-btn"]')).toBeNull();

    // Cancel with unsaved draft prompts confirmation and keeps blocking repeated Cancel clicks until explicit Discard.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-cancel-btn"]'));
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="note-voice-discard-confirm"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-cancel-btn"]'));
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="note-voice-discard-confirm"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-discard-cancel-btn"]'));
    });
    expect(container.querySelector('[data-testid="note-voice-discard-confirm"]')).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-cancel-btn"]'));
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-voice-discard-confirm-btn"]'));
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('maintains VI/EN parity, SSR rendering, Vy-only wording, semantic tokens, and Notes toolbar mounting', () => {
    const viVoice = viMessages.notes.voiceCapture;
    const enVoice = en.notes.voiceCapture;

    expect(collectLeafKeys(viVoice)).toEqual(collectLeafKeys(enVoice));
    const allStrings = [...collectLeafValues(viVoice), ...collectLeafValues(enVoice)];
    for (const s of allStrings) {
      expect(s.trim().length).toBeGreaterThan(0);
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s.toLowerCase()).not.toMatch(/trợ\s*lý|\bassistant\b|hỏi\s+(?:ly|uy|dy|my|ty)/i);
      expect(s).not.toMatch(/\bVy\b/);
    }

    const viHtml = renderToStaticMarkup(
      wrap(<NoteVoiceCaptureDialog open onOpenChange={() => undefined} slug="org-a" notebooks={[]} />, 'vi'),
    );
    const enHtml = renderToStaticMarkup(
      wrap(<NoteVoiceCaptureDialog open onOpenChange={() => undefined} slug="org-a" notebooks={[]} />, 'en'),
    );
    expect(viHtml).toContain('Chuẩn hóa bằng Vy');
    expect(enHtml).toContain('Structure with Vy');
    expect(viHtml.toLowerCase()).not.toContain('trợ lý');
    expect(enHtml.toLowerCase()).not.toContain('assistant');

    const dialogSrc = readFileSync(
      join(import.meta.dirname, '../src/components/notes/note-voice-capture-dialog.tsx'),
      'utf8',
    );
    expect(dialogSrc).toContain('SPDX-License-Identifier: AGPL-3.0-only');
    expect(dialogSrc).toContain('min-h-11');
    expect(dialogSrc).not.toMatch(/(?:\[|['"])#[0-9a-fA-F]{3,8}(?:\]|['"])/);
    expect(dialogSrc).not.toMatch(/\b(?:bg|text|border)-(?:red|blue|green|amber|yellow|gray|slate|zinc|emerald|rose)-\d{2,3}\b/);
    expect(dialogSrc).not.toContain('\u2014');

    const routeSrc = readFileSync(join(import.meta.dirname, '../src/routes/notes.tsx'), 'utf8');
    expect(routeSrc).toContain('LazyNoteVoiceCaptureDialog');
    expect(routeSrc).toContain('data-testid="notes-voice-capture-btn"');
    expect(routeSrc).toContain('VoiceMicIcon');
  });
});
