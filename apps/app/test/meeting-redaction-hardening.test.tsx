// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for DraftRedactionDialog and RedactionNudge hardening (#11652):
// cross-org and cache-epoch fencing, synchronous rescan/reload locks, bounded getter-safe nested
// oRPC error detection, finite count/timestamp formatting, validated task-link slugs and encoded
// task IDs, 44px mobile touch targets, BiDi/control/filler/surrogate display hygiene, excerpt
// bounds, useId-scoped filter/search labelling, and role="alert" error banner semantics.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REDACTION_MARK_BY_KIND,
  type RedactionCandidate,
  type RedactionSelection,
  type TranscriptRedactCandidates,
  type TranscriptRedacted,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };
type RedactCallInput = { meetingId: string; confirmed: boolean; items: RedactionSelection[] };

function makeDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mockState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'org-alpha' as string | null,
  candidatesByMeeting: {} as Record<string, TranscriptRedactCandidates>,
  candidateFetchCalls: [] as string[],
  candidateFetchQueue: [] as Array<{ deferred: Deferred<TranscriptRedactCandidates> }>,
  redactCalls: [] as RedactCallInput[],
  redactQueue: [] as Array<
    { value: TranscriptRedacted } | { error: unknown } | { deferred: Deferred<TranscriptRedacted> }
  >,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError: describeErr } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  mockState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const operationKey = (path: string[], opts?: { input?: unknown; type?: string }) => [
    path,
    {
      ...(opts?.input !== undefined ? { input: opts.input } : {}),
      ...(opts?.type !== undefined ? { type: opts.type } : {}),
    },
  ];
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryKey') {
          return (opts?: { input?: unknown }) => operationKey(path, { input: opts?.input, type: 'query' });
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const queryKey = operationKey(path, { input: opts?.input, type: 'query' });
            const route = path.join('.');
            return {
              queryKey,
              queryFn: async () => {
                const meetingId = typeof opts?.input?.meetingId === 'string' ? opts.input.meetingId : '';
                if (route === 'meetings.transcript.redactCandidates') {
                  mockState.candidateFetchCalls.push(meetingId);
                  const queued = mockState.candidateFetchQueue.shift();
                  if (queued) return queued.deferred.promise;
                  if (mockState.candidatesByMeeting[meetingId] !== undefined) {
                    return structuredClone(mockState.candidatesByMeeting[meetingId]);
                  }
                }
                const cached = mockState.client.getQueryData(queryKey);
                if (cached !== undefined) return cached;
                throw new Error(`not fetched: ${route}`);
              },
            };
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown; type?: string }) => operationKey(path, opts);
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.transcript.redact') {
              const payload = input as RedactCallInput;
              mockState.redactCalls.push(payload);
              const next = mockState.redactQueue.shift();
              if (next && 'deferred' in next) return next.deferred.promise;
              if (next && 'error' in next) throw next.error;
              if (next && 'value' in next) return next.value;
              return {
                meetingId: payload.meetingId,
                redactedCount: payload.items.length,
                countsByKind: { email: 0, phone: payload.items.length, national_id: 0, tax_code: 0, bank_account: 0 },
                droppedVyResults: 0,
                cancelledVyRuns: 0,
                droppedTranslations: 0,
                droppedQueuedMails: 0,
                droppedOwnNotes: 0,
                tasksKeepTitle: 0,
                taskIds: [],
                tasksOpenable: 0,
              } satisfies TranscriptRedacted;
            }
            throw new Error(`unexpected rpc call: ${route}`);
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: mockState.client,
    getCurrentOrg: () => mockState.currentOrg,
    errorMessage: (error: unknown) => describeErr(error, translator(), activeLocale()),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': Boolean(checked),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const Ctx = createContext<{ open: boolean; onOpenChange: (next: boolean) => void }>({
    open: false,
    onOpenChange: () => undefined,
  });
  return {
    Dialog: ({ open, onOpenChange, children }: { open: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) =>
      h(Ctx.Provider, { value: { open, onOpenChange: onOpenChange ?? (() => undefined) } }, children),
    DialogContent: ({
      children,
      closeLabel,
      finalFocus: _finalFocus,
      showCloseButton: _showCloseButton,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      finalFocus?: unknown;
      showCloseButton?: boolean;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(Ctx);
      if (!ctx.open) return null;
      return h(
        'div',
        { role: 'dialog', ...rest },
        children,
        h(
          'button',
          {
            type: 'button',
            'aria-label': closeLabel ?? 'Close',
            'data-testid': 'redaction-dialog-close',
            onClick: () => ctx.onOpenChange(false),
          },
          'x',
        ),
      );
    },
    DialogHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('header', rest, children),
    DialogTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('h2', rest, children),
    DialogDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('p', rest, children),
    DialogFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { orpc } = await import('../src/lib/api.ts');
const {
  DraftRedactionDialog,
  RedactionNudge,
  RedactionReviewContent,
  buildCandidateExcerpt,
  defaultSelectedKeys,
  formatCandidateCount,
  formatRedactionTimestamp,
  isRedactionReloadableError,
  resolveSafeTaskSlug,
  sanitizeRedactionDisplayLabel,
  sanitizeRedactionDisplaySegment,
} = await import('../src/components/meeting-redaction.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const MEETING_A = '01950000-0000-7000-8000-000000011652';
const SEG_A = '01950000-0000-7000-8000-000000021652';
const VERSION = '2026-12-22T06:00:00.000000Z';

function makeCandidate(over: Partial<RedactionCandidate> = {}): RedactionCandidate {
  return {
    surface: 'transcript_segment.text',
    targetId: SEG_A,
    decisionIndex: null,
    kind: 'phone',
    startPos: 5,
    endPos: 17,
    matchText: '0912 345 678',
    mark: REDACTION_MARK_BY_KIND.phone,
    version: VERSION,
    startSeconds: 15,
    ...over,
  };
}

function makeRedactedResult(over: Partial<TranscriptRedacted> = {}): TranscriptRedacted {
  return {
    meetingId: MEETING_A,
    redactedCount: 1,
    countsByKind: { email: 0, phone: 1, national_id: 0, tax_code: 0, bank_account: 0 },
    droppedVyResults: 0,
    cancelledVyRuns: 0,
    droppedTranslations: 0,
    droppedQueuedMails: 0,
    droppedOwnNotes: 0,
    tasksKeepTitle: 0,
    taskIds: [],
    tasksOpenable: 0,
    ...over,
  };
}

function renderSsr(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={mockState.client}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          {node}
        </IntlProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function findElementById(root: FakeDomNode, id: string | null): FakeDomNode | undefined {
  if (!id) return undefined;
  return root.querySelectorAll('[id]').find((el) => el.getAttribute('id') === id);
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    await Promise.resolve();
  }
}

describe('isRedactionReloadableError bounded getter-safe walker (#11652)', () => {
  it('detects all four reloadable codes across direct and nested data/cause/error/response wrappers', () => {
    expect(isRedactionReloadableError({ code: 'REDACTION_STALE' })).toBe(true);
    expect(isRedactionReloadableError({ data: { code: 'REDACTION_SPAN_MISMATCH' } })).toBe(true);
    expect(isRedactionReloadableError({ cause: { error: { code: 'REDACTION_DUPLICATE_SELECTION' } } })).toBe(true);
    expect(isRedactionReloadableError({ response: { data: { message: ' REDACTION_PUBLISHED_IMMUTABLE ' } } })).toBe(true);
    expect(isRedactionReloadableError({ cause: { response: { error: 'REDACTION_STALE' } } })).toBe(true);

    expect(isRedactionReloadableError({ data: { code: 'REDACTION_TOO_LONG' } })).toBe(false);
    expect(isRedactionReloadableError({ cause: { code: 'VY_RUN_BUSY' } })).toBe(false);
    expect(isRedactionReloadableError(null)).toBe(false);
    expect(isRedactionReloadableError(undefined)).toBe(false);
    expect(isRedactionReloadableError(42)).toBe(false);
  });

  it('bounds depth at 6 and nodes at 32, handles cycles, and ignores throwing getters safely', () => {
    // Depth 6 reaches the leaf; depth 7 stops before reaching it.
    const atDepth6 = { cause: { data: { error: { response: { cause: { data: { code: 'REDACTION_STALE' } } } } } } };
    const atDepth7 = { cause: atDepth6 };
    expect(isRedactionReloadableError(atDepth6)).toBe(true);
    expect(isRedactionReloadableError(atDepth7)).toBe(false);

    // Cyclic graph must terminate cleanly.
    const cyclic: Record<string, unknown> = { code: 'OTHER' };
    const child: Record<string, unknown> = { response: cyclic };
    cyclic.cause = child;
    cyclic.data = cyclic;
    expect(isRedactionReloadableError(cyclic)).toBe(false);

    // Build a 4-ary tree of depth 3 (> 32 nodes) with reloadable code placed past the 32-node visit budget.
    const wideRoot: Record<string, unknown> = {};
    const makeLayer = (depth: number, counter: { n: number }): Record<string, unknown> => {
      const id = counter.n;
      counter.n += 1;
      if (depth === 0) return { code: id > 40 ? 'REDACTION_STALE' : 'NOPE' };
      return {
        data: makeLayer(depth - 1, counter),
        cause: makeLayer(depth - 1, counter),
        error: makeLayer(depth - 1, counter),
        response: makeLayer(depth - 1, counter),
      };
    };
    wideRoot.cause = makeLayer(3, { n: 0 });
    expect(isRedactionReloadableError(wideRoot)).toBe(false);

    // Throwing getters on code/cause/data must not prevent reading a valid sibling response.
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'code', {
      get() {
        throw new Error('boom code');
      },
    });
    Object.defineProperty(hostile, 'cause', {
      get() {
        throw new Error('boom cause');
      },
    });
    Object.defineProperty(hostile, 'data', {
      get() {
        throw new Error('boom data');
      },
    });
    hostile.response = { error: { code: 'REDACTION_SPAN_MISMATCH' } };
    expect(isRedactionReloadableError(hostile)).toBe(true);
  });
});

describe('finite counts/timestamps, safe task slugs, display hygiene, and excerpt bounds (#11652)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('clamps non-finite and negative numbers in formatCandidateCount and formatRedactionTimestamp', () => {
    expect(formatCandidateCount(Number.NaN, false)).toBe('0');
    expect(formatCandidateCount(Number.POSITIVE_INFINITY, true)).toBe('0+');
    expect(formatCandidateCount(Number.NEGATIVE_INFINITY, false)).toBe('0');
    expect(formatCandidateCount(-12, true)).toBe('0+');
    expect(formatCandidateCount(4.9, false)).toBe('4');

    expect(formatRedactionTimestamp(Number.NaN)).toBe('0:00');
    expect(formatRedactionTimestamp(Number.POSITIVE_INFINITY)).toBe('0:00');
    expect(formatRedactionTimestamp(Number.NEGATIVE_INFINITY)).toBe('0:00');
    expect(formatRedactionTimestamp(-99)).toBe('0:00');
    expect(formatRedactionTimestamp(3661.8)).toBe('1:01:01');
  });

  it('validates taskSlug against format rules and reserved root segments, and encodes task IDs cleanly', () => {
    expect(resolveSafeTaskSlug('cty-a')).toBe('cty-a');
    expect(resolveSafeTaskSlug('Acme-123')).toBe('Acme-123');
    expect(resolveSafeTaskSlug('login')).toBeUndefined();
    expect(resolveSafeTaskSlug('LOGIN')).toBeUndefined();
    expect(resolveSafeTaskSlug('api')).toBeUndefined();
    expect(resolveSafeTaskSlug('oauth')).toBeUndefined();
    expect(resolveSafeTaskSlug('o')).toBeUndefined();
    expect(resolveSafeTaskSlug('admin')).toBeUndefined();
    expect(resolveSafeTaskSlug('meetings')).toBeUndefined();
    expect(resolveSafeTaskSlug('../evil')).toBeUndefined();
    expect(resolveSafeTaskSlug('a/b')).toBeUndefined();
    expect(resolveSafeTaskSlug('-bad')).toBeUndefined();
    expect(resolveSafeTaskSlug('a'.repeat(64))).toBeUndefined();
    expect(resolveSafeTaskSlug('')).toBeUndefined();

    // Window pathname fallback validates reserved segments and legacy /o/<slug> prefixes.
    vi.stubGlobal('window', { location: { pathname: '/o/acme-vn/meetings/123' } });
    expect(resolveSafeTaskSlug(undefined)).toBe('acme-vn');
    vi.stubGlobal('window', { location: { pathname: '/login/redirect' } });
    expect(resolveSafeTaskSlug(undefined)).toBeUndefined();
    vi.stubGlobal('window', { location: { pathname: '/o/api/meetings/123' } });
    expect(resolveSafeTaskSlug(undefined)).toBeUndefined();

    // RedactionNudge omits links for reserved/invalid slugs, encodes task IDs, drops traversal IDs, and keeps PHONE_TARGET.
    const done = makeRedactedResult({
      tasksKeepTitle: 3,
      taskIds: ['task/1?x=2#frag', '..', '.', '   ', 'safe-id'],
      tasksOpenable: 3,
    });
    const safeHtml = renderSsr(
      <RedactionNudge count={Number.NaN} truncated={false} onOpen={() => undefined} testId="n" lastRedacted={done} showDone slug="cty-a" />,
      'vi',
    );
    expect(safeHtml).toContain('href="/cty-a/tasks/task%2F1%3Fx%3D2%23frag"');
    expect(safeHtml).toContain('href="/cty-a/tasks/safe-id"');
    expect(safeHtml).not.toContain('/tasks/..');
    expect(safeHtml).not.toContain('/tasks/.');
    expect(safeHtml).toContain('max-md:min-h-11');
    expect(safeHtml).not.toContain('NaN');

    const blockedSlugHtml = renderSsr(
      <RedactionNudge count={0} truncated={false} onOpen={() => undefined} testId="n" lastRedacted={done} showDone slug="login" />,
      'vi',
    );
    expect(blockedSlugHtml).not.toContain('data-testid="redaction-task-links"');
    expect(blockedSlugHtml).not.toContain('/login/tasks/');

    // Non-finite/negative count without done banner renders null (no NaN/Infinity/empty box).
    expect(renderSsr(<RedactionNudge count={Number.NaN} truncated={false} onOpen={() => undefined} testId="n" />, 'vi')).toBe('');
    expect(renderSsr(<RedactionNudge count={-5} truncated={false} onOpen={() => undefined} testId="n" />, 'vi')).toBe('');
    expect(renderSsr(<RedactionNudge count={Number.POSITIVE_INFINITY} truncated onOpen={() => undefined} testId="n" />, 'vi')).toBe('');
  });

  it('strips BiDi overrides, controls, invisible fillers, and lone surrogates while keeping valid emoji and guarding excerpt bounds', () => {
    const dirty = 'Anh\u202E Minh\u202C\u0007\u001B\u009B\u200B\u3164\uD800\u{E0041} 👨‍👩‍👧 😊';
    const cleanLabel = sanitizeRedactionDisplayLabel(dirty);
    expect(cleanLabel).toBe('Anh Minh 👨‍👩‍👧 😊');
    expect(sanitizeRedactionDisplayLabel('\u202E\u3164\uFE0F\uD800')).toBe('');
    expect(sanitizeRedactionDisplaySegment('  \u202E0912\u202C ')).toBe('  0912 ');

    // Code-point alignment happens on raw text first, then unsafe chars are stripped from segments.
    const rawSource = 'Gọi \u202E0912 345 678\u202C \u0007ngay\uD800 nhé';
    // 1:'G' 2:'ọ' 3:'i' 4:' ' 5:'\u202E' 6:'0'..17:'8' 18:'\u202C' (29 code points total)
    expect(buildCandidateExcerpt(rawSource, 6, 18, '0912 345 678', 8)).toEqual({
      before: 'Gọi ',
      match: '0912 345 678',
      after: ' ngay...',
    });
    expect(buildCandidateExcerpt(rawSource, 6, 18, '0912 345 678', 12)).toEqual({
      before: 'Gọi ',
      match: '0912 345 678',
      after: ' ngay nhé',
    });

    // Non-finite, negative, or fractional bounds fail safe cleanly.
    expect(buildCandidateExcerpt(rawSource, Number.NaN, 18, '0912\u202E 345 678', 8)).toEqual({
      before: '',
      match: '0912 345 678',
      after: '',
    });
    expect(buildCandidateExcerpt(rawSource, -2, 18, '0912 345 678', 8)).toEqual({
      before: '',
      match: '0912 345 678',
      after: '',
    });
    expect(buildCandidateExcerpt(rawSource, 6.5, 18, '0912 345 678', 8)).toEqual({
      before: '',
      match: '0912 345 678',
      after: '',
    });
    expect(buildCandidateExcerpt(rawSource, 6, 18, '0912 345 678', -10)).toEqual({
      before: '',
      match: '0912 345 678',
      after: '',
    });
    expect(buildCandidateExcerpt(rawSource, 6, 18, '0912 345 678', Number.NaN)).toEqual({
      before: '',
      match: '0912 345 678',
      after: '',
    });

    // Infinity radius is bounded to the default excerpt radius instead of dumping an entire document.
    const longPrefix = 'A'.repeat(120);
    const longSuffix = 'B'.repeat(120);
    const longText = `${longPrefix}0912 345 678${longSuffix}`;
    const bounded = buildCandidateExcerpt(longText, 121, 133, '0912 345 678', Number.POSITIVE_INFINITY);
    expect(bounded.before).toBe(`...${'A'.repeat(36)}`);
    expect(bounded.after).toBe(`${'B'.repeat(36)}...`);
  });
});

describe('DraftRedactionDialog org/epoch fencing, rescan lock, and RedactionReviewContent a11y/hygiene (#11652)', () => {
  const domHarness = createScopedDomHarness(() => {
    mockState.client.clear();
    mockState.currentOrg = 'org-alpha';
    setCurrentOrg('org-alpha');
    mockState.candidatesByMeeting = {};
    mockState.candidateFetchCalls.length = 0;
    mockState.candidateFetchQueue.length = 0;
    mockState.redactCalls.length = 0;
    mockState.redactQueue.length = 0;
  });

  beforeEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    mockState.currentOrg = 'org-alpha';
    setCurrentOrg('org-alpha');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  function mount(locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      render: async (node: ReactNode) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={mockState.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {node}
              </IntlProvider>
            </QueryClientProvider>,
          );
          await flushMicrotasks();
        });
      },
    };
  }

  function setCache(queryKey: readonly unknown[], value: unknown): void {
    mockState.client.setQueryData(queryKey, value);
  }

  function seedMeeting(meetingId: string, candidate: RedactionCandidate): void {
    const data: TranscriptRedactCandidates = {
      meetingId,
      titleEditable: true,
      candidates: [candidate],
      truncated: false,
    };
    mockState.candidatesByMeeting[meetingId] = data;
    mockState.client.setQueryData(orpc.meetings.transcript.redactCandidates.queryKey({ input: { meetingId } }), data);
    setCache(orpc.meetings.get.queryKey({ input: { meetingId } }), { id: meetingId, title: 'Meeting' });
  }

  it('fences onSuccess, onError, onSettled, and cache invalidations across org switches and cache-epoch bumps', async () => {
    seedMeeting(MEETING_A, makeCandidate());

    const deferredSuccess = makeDeferred<TranscriptRedacted>();
    mockState.redactQueue.push({ deferred: deferredSuccess });

    const onOpenChangeA = vi.fn();
    const onRedactedA = vi.fn();
    const onOpenChangeB = vi.fn();
    const onRedactedB = vi.fn();

    const { container, render } = mount('vi');
    await render(
      <DraftRedactionDialog
        meetingId={MEETING_A}
        open
        onOpenChange={onOpenChangeA}
        sources={{}}
        enabled
        onRedacted={onRedactedA}
      />,
    );

    // Start redaction in org-alpha.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="redaction-confirm"]'));
      await flushMicrotasks();
    });
    expect(mockState.redactCalls).toHaveLength(1);

    // Switch to org-beta while org-alpha's mutation is in flight.
    mockState.currentOrg = 'org-beta';
    setCurrentOrg('org-beta');
    await render(
      <DraftRedactionDialog
        meetingId={MEETING_A}
        open
        onOpenChange={onOpenChangeB}
        sources={{}}
        enabled
        onRedacted={onRedactedB}
      />,
    );

    // Org-beta is not locked by org-alpha's in-flight mutation.
    expect(container.querySelector('[data-testid="redaction-confirm"]')?.disabled).toBe(false);

    // Resolve org-alpha's late mutation: must NOT invalidate org-beta's cache, invoke onRedacted, or close org-beta's dialog.
    const invalidateSpy = vi.spyOn(mockState.client, 'invalidateQueries');
    await act(async () => {
      deferredSuccess.resolve(makeRedactedResult({ meetingId: MEETING_A }));
      await flushMicrotasks();
    });

    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(onRedactedA).not.toHaveBeenCalled();
    expect(onRedactedB).not.toHaveBeenCalled();
    expect(onOpenChangeA).not.toHaveBeenCalled();
    expect(onOpenChangeB).not.toHaveBeenCalled();
    expect(mockState.client.getQueryState(orpc.meetings.get.queryKey({ input: { meetingId: MEETING_A } }))?.isInvalidated).toBe(false);

    // Now test cache-epoch bump fencing for onError + onSuccess without changing org slug.
    const deferredEpochError = makeDeferred<TranscriptRedacted>();
    mockState.redactQueue.push({ deferred: deferredEpochError });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="redaction-confirm"]'));
      await flushMicrotasks();
    });
    expect(mockState.redactCalls).toHaveLength(2);

    bumpCacheEpoch(mockState.client);
    await render(
      <DraftRedactionDialog
        meetingId={MEETING_A}
        open
        onOpenChange={onOpenChangeB}
        sources={{}}
        enabled
        onRedacted={onRedactedB}
      />,
    );

    await act(async () => {
      deferredEpochError.reject({ cause: { data: { code: 'REDACTION_STALE' } } });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="redaction-error"]')).toBeNull();

    // Stale render-scope click before React re-renders after org switch must abort without firing RPC or invalidations.
    mockState.currentOrg = 'org-gamma';
    setCurrentOrg('org-gamma');
    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="redaction-confirm"]'));
      clickNode(container.querySelector('[data-testid="redaction-rescan"]'));
      await flushMicrotasks();
    });
    expect(mockState.redactCalls).toHaveLength(2);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('prevents duplicate audited redactCandidates scans on rapid rescan and reload clicks', async () => {
    seedMeeting(MEETING_A, makeCandidate());

    const { container, render } = mount('vi');
    await render(
      <DraftRedactionDialog
        meetingId={MEETING_A}
        open
        onOpenChange={() => undefined}
        sources={{}}
        enabled
        onRedacted={() => undefined}
      />,
    );

    // Rapid double-click on Rescan in the same tick fires only one audited scan.
    const rescanDeferred = makeDeferred<TranscriptRedactCandidates>();
    mockState.candidateFetchCalls.length = 0;
    mockState.candidateFetchQueue.push({ deferred: rescanDeferred });

    const rescanBtn = container.querySelector('[data-testid="redaction-rescan"]');
    await act(async () => {
      clickNode(rescanBtn);
      clickNode(rescanBtn);
      await flushMicrotasks();
    });
    expect(mockState.candidateFetchCalls).toEqual([MEETING_A]);

    // Release the first rescan; subsequent click is allowed cleanly.
    await act(async () => {
      rescanDeferred.resolve(mockState.candidatesByMeeting[MEETING_A]!);
      await flushMicrotasks();
    });

    // Nested reloadable oRPC error exposes reload button with role="alert", and rapid double-click on Reload fires once.
    mockState.redactQueue.push({ error: { cause: { data: { code: 'REDACTION_STALE' } } } });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="redaction-confirm"]'));
      await flushMicrotasks();
    });

    const errorBanner = container.querySelector('[data-testid="redaction-error"]');
    expect(errorBanner?.getAttribute('role')).toBe('alert');
    const reloadBtn = container.querySelector('[data-testid="redaction-reload"]');
    expect(reloadBtn).not.toBeNull();

    const reloadDeferred = makeDeferred<TranscriptRedactCandidates>();
    mockState.candidateFetchCalls.length = 0;
    mockState.candidateFetchQueue.push({ deferred: reloadDeferred });

    await act(async () => {
      clickNode(reloadBtn);
      clickNode(reloadBtn);
      await flushMicrotasks();
    });
    expect(mockState.candidateFetchCalls).toEqual([MEETING_A]);

    await act(async () => {
      reloadDeferred.resolve(mockState.candidatesByMeeting[MEETING_A]!);
      await flushMicrotasks();
    });
  });

  it('sanitizes rendered PII previews/speakers/marks, scopes filter/search IDs with useId, and sets role="alert" and 44px mobile checkbox targets', async () => {
    const dirtyCandidate = makeCandidate({
      startPos: 6,
      endPos: 18,
      matchText: '0912 345 678',
      mark: '[đã ẩn:\u202E số điện thoại\u0007\uD800]',
      startSeconds: Number.NaN,
    });
    const data: TranscriptRedactCandidates = {
      meetingId: MEETING_A,
      titleEditable: true,
      candidates: [dirtyCandidate],
      truncated: false,
    };
    const sources = {
      segments: [
        {
          id: SEG_A,
          startSeconds: 15,
          endSeconds: 20,
          speakerLabel: 'Anh\u202E Minh\u202C\u0007\u3164\uD800',
          text: 'Gọi \u202E0912 345 678\u202C \u0007ngay\uD800',
          stage: 'draft' as const,
          corrected: false,
          source: 'ludy' as const,
        },
      ],
    };

    // Hostile throwing error still renders role="alert" safely without crashing.
    const hostileErr = {};
    Object.defineProperty(hostileErr, 'message', {
      get() {
        throw new Error('getter exploded');
      },
    });
    Object.defineProperty(hostileErr, 'code', {
      get() {
        throw new Error('code exploded');
      },
    });
    Object.defineProperty(hostileErr, 'data', {
      value: { code: 'REDACTION_PUBLISHED_IMMUTABLE' },
    });

    const { container, render } = mount('vi');
    await render(
      <div>
        <div data-testid="instance-1">
          <RedactionReviewContent
            data={data}
            isLoading={false}
            queryError={null}
            sources={sources}
            selectedKeys={defaultSelectedKeys([dirtyCandidate])}
            onToggleKey={() => undefined}
            onSelectAll={() => undefined}
            onClearAll={() => undefined}
            onRescan={() => undefined}
            onConfirm={() => undefined}
            onCancel={() => undefined}
            onReload={() => undefined}
            isSubmitting={false}
            submitError={hostileErr}
          />
        </div>
        <div data-testid="instance-2">
          <RedactionReviewContent
            data={data}
            isLoading={false}
            queryError={null}
            sources={sources}
            selectedKeys={defaultSelectedKeys([dirtyCandidate])}
            onToggleKey={() => undefined}
            onSelectAll={() => undefined}
            onClearAll={() => undefined}
            onRescan={() => undefined}
            onConfirm={() => undefined}
            onCancel={() => undefined}
            onReload={() => undefined}
            isSubmitting={false}
            submitError={null}
          />
        </div>
      </div>,
    );

    const inst1 = container.querySelector('[data-testid="instance-1"]')!;
    const inst2 = container.querySelector('[data-testid="instance-2"]')!;

    // Display hygiene: zero BiDi/control/filler/lone-surrogate or NaN timestamp in rendered DOM.
    const row = inst1.querySelector('[data-testid="redaction-candidate"]')!;
    expect(row.textContent).toContain('Anh Minh');
    expect(row.textContent).not.toMatch(/[\u202E\u202C\u3164\uD800]/);
    expect(row.textContent).not.toContain('\u0007');
    expect(row.textContent).not.toContain('NaN');
    const markEl = inst1.querySelector('[data-testid="redaction-mark"]')!;
    expect(markEl.textContent).toContain('[đã ẩn: số điện thoại]');
    expect(markEl.textContent).not.toMatch(/[\u202E\uD800]/);
    expect(markEl.textContent).not.toContain('\u0007');

    // Checkbox row and checkbox wrapper meet 44px mobile touch target requirements.
    const rowLabel = row.querySelector('label');
    expect(rowLabel?.className).toContain('min-h-11');
    expect(rowLabel?.className).toContain('max-md:min-h-11');
    const checkbox = row.querySelector('[role="checkbox"]');
    expect(checkbox?.parentNode?.className).toContain('max-md:min-h-11');
    expect(checkbox?.parentNode?.className).toContain('max-md:min-w-11');

    // useId()-scoped accessible labels link filter groups and search input uniquely per instance.
    const kindGroup1 = inst1.querySelector('[data-testid="redaction-kind-filters"]')!;
    const kindLabelId1 = kindGroup1.getAttribute('aria-labelledby');
    expect(kindLabelId1).toBeTruthy();
    expect(findElementById(inst1, kindLabelId1)?.textContent).toBe(viMessages.meetings.redaction.filterKindsLabel);

    const surfaceGroup1 = inst1.querySelector('[data-testid="redaction-surface-filters"]')!;
    const surfaceLabelId1 = surfaceGroup1.getAttribute('aria-labelledby');
    expect(surfaceLabelId1).toBeTruthy();
    expect(findElementById(inst1, surfaceLabelId1)?.textContent).toBe(viMessages.meetings.redaction.filterSurfacesLabel);

    const search1 = inst1.querySelector('[data-testid="redaction-search"]')!;
    const search2 = inst2.querySelector('[data-testid="redaction-search"]')!;
    const searchId1 = search1.getAttribute('id');
    const searchId2 = search2.getAttribute('id');
    expect(searchId1).toBeTruthy();
    expect(searchId2).toBeTruthy();
    expect(searchId1).not.toBe(searchId2);
    const searchLabelId1 = search1.getAttribute('aria-labelledby');
    const searchLabelEl1 = findElementById(inst1, searchLabelId1);
    expect(searchLabelEl1?.getAttribute('for')).toBe(searchId1);
    expect(searchLabelEl1?.textContent).toBe(viMessages.meetings.redaction.searchLabel);

    // Error banner carries role="alert" and exposes reload prompt for nested reloadable code even with throwing getters.
    const errBanner = inst1.querySelector('[data-testid="redaction-error"]');
    expect(errBanner?.getAttribute('role')).toBe('alert');
    expect(inst1.querySelector('[data-testid="redaction-reload"]')).not.toBeNull();
  });
});
