// SPDX-License-Identifier: AGPL-3.0-only
// Unit, StrictMode mounted DOM, cross-entity state-isolation, clipboard fallback, AI-off starter chips,
// keyboard ergonomics, mobile touch target, and VI/EN i18n parity tests for the Ask Workbench (#9875).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASK_QUESTION_MAX,
  ASK_QUESTION_MIN,
  askKeywords,
  type AskAnswer,
  type AskInput,
  type AskLines,
  type AskStatus,
  type DecisionAskAnswer,
  type DecisionAskInput,
  type DecisionRegisterRow,
  type MeetingSearchHit,
  type MeetingSearchResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  ASK_CLOCK_MAX_SECONDS,
  ASK_STARTER_IDS,
  ASK_WORKBENCH_SCOPES,
  copyText,
  defaultFormatDate,
  formatAskAnswerCopy,
  formatAskClock,
  formatDecisionAskAnswerCopy,
  getAskCharCountState,
  getAskStarters,
  sanitizeAskCopyText,
  shouldClearAskOnEscape,
  shouldSubmitAskShortcut,
  type AskStarterId,
} from '../src/lib/meeting-ask-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '00000000-0000-4000-8000-000000009871';
const MEETING_B = '00000000-0000-4000-8000-000000009872';
const SEG_A = '10000000-0000-4000-8000-000000009871';
const SEG_B = '10000000-0000-4000-8000-000000009872';
const PARTY_A = '20000000-0000-4000-8000-000000009871';
const PARTY_B = '20000000-0000-4000-8000-000000009872';
const DEAL_A = '30000000-0000-4000-8000-000000009871';
const SERIES_A = '40000000-0000-4000-8000-000000009871';
const SERIES_B = '40000000-0000-4000-8000-000000009872';

type MockMeter = {
  aiOn: boolean;
  state: 'none' | 'ok' | 'warn' | 'stop';
  percent: number | null;
  scope: string | null;
  resetAt: string;
};

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  askStatus: null as AskStatus | null,
  aiMeter: null as MockMeter | null,
  askCalls: [] as AskInput[],
  askHandler: null as null | ((input: AskInput) => Promise<AskAnswer>),
  decisionAskCalls: [] as DecisionAskInput[],
  decisionAskHandler: null as null | ((input: DecisionAskInput) => Promise<DecisionAskAnswer>),
  linesCalls: [] as Array<Record<string, unknown>>,
  linesHandler: null as null | ((input: Record<string, unknown>) => Promise<AskLines>),
  searchCalls: [] as Array<Record<string, unknown>>,
  searchHandler: null as null | ((input: Record<string, unknown>) => Promise<MeetingSearchResult>),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const key = opts?.input === undefined ? path : [...path, opts.input];
            return {
              queryKey: key,
              queryFn: async () => {
                if (route === 'meetings.ask.status') return state.askStatus;
                if (route === 'ai.meter') return state.aiMeter;
                if (route === 'meetings.ask.lines') {
                  const input = opts?.input ?? {};
                  state.linesCalls.push(input);
                  if (!state.linesHandler) return { lines: [] };
                  return state.linesHandler(input);
                }
                if (route === 'meetings.search') {
                  const input = opts?.input ?? {};
                  state.searchCalls.push(input);
                  if (!state.searchHandler) return { hits: [], hasMore: false, capped: false };
                  return state.searchHandler(input);
                }
                return null;
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.ask.ask') {
              const typed = input as AskInput;
              state.askCalls.push(typed);
              if (!state.askHandler) throw new Error('missing askHandler');
              return state.askHandler(typed);
            }
            if (route === 'meetings.decisions.ask') {
              const typed = input as DecisionAskInput;
              state.decisionAskCalls.push(typed);
              if (!state.decisionAskHandler) throw new Error('missing decisionAskHandler');
              return state.decisionAskHandler(typed);
            }
            return null;
          };
        }
        if (prop === 'key' || prop === 'queryKey') return () => path;
        return makeApi([...path, prop]);
      },
    });
  return {
    orpc: makeApi([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    aiAmount: (v: string) => `$${v}`,
    number: (v: number | bigint | string) => String(v),
  }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: `${(to ?? '').replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '')}${search?.seg ? `?seg=${search.seg}` : ''}`,
          ...rest,
        },
        children,
      ),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AskResult, MeetingAsk } = await import('../src/components/meeting-ask.tsx');
const { AskThisResult, MeetingAskThis } = await import('../src/components/meeting-ask-this.tsx');
const { MeetingAskCustomer } = await import('../src/components/meeting-ask-customer.tsx');
const { DecisionAskResult, MeetingDecisionsAsk } = await import('../src/components/meeting-decisions-ask.tsx');

const ON_STATUS: AskStatus = {
  enabled: true,
  reason: null,
  estimate: { inputTokens: 6800, outputTokens: 600, cost: '0.0294' },
};
const UNPRICED_STATUS: AskStatus = {
  enabled: true,
  reason: null,
  estimate: { inputTokens: 6800, outputTokens: 600, cost: null },
};
const OK_METER: MockMeter = {
  aiOn: true,
  state: 'ok',
  percent: 40,
  scope: null,
  resetAt: '2026-12-31T00:00:00.000Z',
};
const LOW_METER: MockMeter = {
  aiOn: true,
  state: 'warn',
  percent: 90,
  scope: null,
  resetAt: '2026-12-31T00:00:00.000Z',
};

const sampleHit = (over: Partial<MeetingSearchHit> = {}): MeetingSearchHit => ({
  meetingId: MEETING_A,
  meetingTitle: 'Họp giao ban tuần 12',
  heldAt: '2026-12-01T02:00:00.000Z',
  segmentId: SEG_A,
  startSeconds: 754,
  speakerLabel: 'Chị Lan',
  text: 'Khách A chốt chiết khấu 8% cho hợp đồng năm.',
  stage: 'published',
  ...over,
});

const sampleDecisionRow = (over: Partial<DecisionRegisterRow> = {}): DecisionRegisterRow => ({
  meetingId: MEETING_A,
  meetingTitle: 'Họp giao ban tuần 12',
  heldAt: '2026-12-01T02:00:00.000Z',
  heldOn: '2026-12-01',
  seriesId: SERIES_A,
  position: 1,
  text: 'Chốt chiết khấu 8% cho hợp đồng năm.',
  ...over,
});

const sampleAnswer = (text: string, hitOver: Partial<MeetingSearchHit> = {}): AskAnswer => ({
  state: 'answered',
  errorCode: null,
  sentences: [{ text, sources: [0] }],
  sources: [sampleHit(hitOver)],
  hits: [],
  dropped: 0,
});

const sampleDecisionAnswer = (text: string, rowOver: Partial<DecisionRegisterRow> = {}): DecisionAskAnswer => ({
  state: 'answered',
  errorCode: null,
  sentences: [{ text, sources: [0] }],
  sources: [sampleDecisionRow(rowOver)],
  hits: [],
  dropped: 0,
});

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeTextarea(node: FakeDomNode | null, nextValue: string): void {
  if (!node) throw new Error('missing textarea');
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode | null, nextValue: string): void {
  if (!node) throw new Error('missing select');
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null): void {
  if (!node) throw new Error('missing clickable node');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(node: FakeDomNode | null): void {
  if (!node) throw new Error('missing form');
  node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function keyDown(
  node: FakeDomNode | null,
  opts: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; isComposing?: boolean; keyCode?: number },
): void {
  if (!node) throw new Error('missing keydown target');
  node.dispatchEvent({
    type: 'keydown',
    bubbles: true,
    cancelable: true,
    key: opts.key,
    ctrlKey: opts.ctrlKey ?? false,
    metaKey: opts.metaKey ?? false,
    altKey: opts.altKey ?? false,
    isComposing: opts.isComposing ?? false,
    keyCode: opts.keyCode ?? 0,
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flattenMessages(node: unknown, prefix = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[prefix, node]];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
    flattenMessages(v, prefix ? `${prefix}.${k}` : k),
  );
}

describe('meeting-ask-workbench pure helpers (issue 9875)', () => {
  it('formats AskAnswer plain text with inline citations and scrubs UUIDs, bidi, and control chars', () => {
    const answer: AskAnswer = {
      state: 'answered',
      errorCode: null,
      sentences: [
        { text: `Khách A chốt chiết khấu 8%\u202E (${MEETING_A})`, sources: [0, 0] },
        { text: 'Giao hàng trước ngày 20/12.\nCó kiểm tra lại.', sources: [1, 0] },
      ],
      sources: [
        sampleHit({ meetingTitle: `Họp báo giá\t${SEG_A}`, heldAt: '2026-12-01T02:00:00.000Z', startSeconds: 754 }),
        sampleHit({ meetingTitle: 'Họp triển khai', heldAt: '2026-12-02T02:00:00.000Z', startSeconds: 61, segmentId: SEG_B }),
      ],
      hits: [],
      dropped: 0,
    };
    const formatted = formatAskAnswerCopy(answer, {
      question: `Chiết khấu bao nhiêu? ${PARTY_A}`,
      formatDate: (iso) => iso.slice(0, 10),
    });
    expect(formatted).toBe(
      [
        'Chiết khấu bao nhiêu?',
        '1. Khách A chốt chiết khấu 8% (Họp báo giá, 2026-12-01 [12:34])',
        '2. Giao hàng trước ngày 20/12. Có kiểm tra lại. (Họp triển khai, 2026-12-02 [1:01]; Họp báo giá, 2026-12-01 [12:34])',
      ].join('\n'),
    );
    expect(formatted).not.toContain(MEETING_A);
    expect(formatted).not.toContain(SEG_A);
    expect(formatted).not.toContain(PARTY_A);
    expect(formatted).not.toContain('\u202E');

    expect(formatAskAnswerCopy({ state: 'none', errorCode: null, sentences: [], sources: [], hits: [], dropped: 0 })).toBe('');
    expect(formatAskAnswerCopy({ state: 'failed', errorCode: 'ASK_TIMEOUT', sentences: [], sources: [], hits: [], dropped: 0 })).toBe('');
    expect(formatAskClock(3725.9)).toBe('1:02:05');
    expect(formatAskClock(-4)).toBe('0:00');
    expect(sanitizeAskCopyText(` \u200F${MEETING_A}\t `)).toBe('');
  });

  it('formats DecisionAskAnswer plain text with inline citations and scrubs unsafe characters', () => {
    const answer: DecisionAskAnswer = {
      state: 'answered',
      errorCode: null,
      sentences: [{ text: `Chốt giá gói năm\u200F ${SERIES_A}`, sources: [0] }],
      sources: [sampleDecisionRow({ meetingTitle: `Họp HĐQT ${MEETING_A}`, heldAt: '2026-12-05T03:00:00.000Z' })],
      hits: [],
      dropped: 0,
    };
    const formatted = formatDecisionAskAnswerCopy(answer, { formatDate: (iso) => iso.slice(0, 10) });
    expect(formatted).toBe('1. Chốt giá gói năm (Họp HĐQT, 2026-12-05)');
    expect(formatted).not.toContain(SERIES_A);
    expect(formatted).not.toContain(MEETING_A);
    expect(formatDecisionAskAnswerCopy({ state: 'none', errorCode: null, sentences: [], sources: [], hits: [], dropped: 0 })).toBe('');
  });

  it('copies text via Clipboard API first, falls back to execCommand when unavailable or rejected, and rejects empty text', async () => {
    expect(await copyText('   ')).toBe(false);

    const writeText = vi.fn(async () => undefined);
    expect(await copyText('Hello', { clipboard: { writeText } })).toBe(true);
    expect(writeText).toHaveBeenCalledWith('Hello');

    const appended: unknown[] = [];
    const removed: unknown[] = [];
    const focus = vi.fn();
    const select = vi.fn();
    const setAttribute = vi.fn();
    const prevFocus = vi.fn();
    const createdArea = { value: '', setAttribute, style: { position: '', left: '', top: '' }, focus, select };
    const execCommand = vi.fn(() => true);
    const fallbackDoc = {
      activeElement: { focus: prevFocus },
      createElement: vi.fn(() => createdArea),
      body: {
        appendChild: (node: unknown) => appended.push(node),
        removeChild: (node: unknown) => removed.push(node),
      },
      execCommand,
    };
    const ok = await copyText('Fallback text', {
      clipboard: { writeText: async () => Promise.reject(new Error('denied')) },
      document: fallbackDoc,
    });
    expect(ok).toBe(true);
    expect(createdArea.value).toBe('Fallback text');
    expect(setAttribute).toHaveBeenCalledWith('readonly', '');
    expect(focus).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(appended).toHaveLength(1);
    expect(removed).toHaveLength(1);
    expect(prevFocus).toHaveBeenCalledTimes(1);

    expect(
      await copyText('No way', {
        clipboard: undefined,
        document: { ...fallbackDoc, execCommand: () => false },
      }),
    ).toBe(false);
  });

  it('guards Ctrl/Cmd+Enter and Escape keyboard helpers with isImeComposing and computes char-count thresholds', () => {
    expect(shouldSubmitAskShortcut({ key: 'Enter', ctrlKey: true })).toBe(true);
    expect(shouldSubmitAskShortcut({ key: 'Enter', metaKey: true })).toBe(true);
    expect(shouldSubmitAskShortcut({ key: 'Enter' })).toBe(false);
    expect(shouldSubmitAskShortcut({ key: 'Enter', ctrlKey: true, altKey: true })).toBe(false);
    expect(shouldSubmitAskShortcut({ key: 'Enter', ctrlKey: true, isComposing: true })).toBe(false);
    expect(shouldSubmitAskShortcut({ key: 'Enter', metaKey: true, nativeEvent: { isComposing: true } })).toBe(false);
    expect(shouldSubmitAskShortcut({ key: 'Enter', ctrlKey: true, keyCode: 229 })).toBe(false);
    expect(shouldSubmitAskShortcut({ key: 'Enter', ctrlKey: true, nativeEvent: { keyCode: 229 } })).toBe(false);

    expect(shouldClearAskOnEscape({ key: 'Escape' }, true)).toBe(true);
    expect(shouldClearAskOnEscape({ key: 'Escape' }, false)).toBe(false);
    expect(shouldClearAskOnEscape({ key: 'Escape', ctrlKey: true }, true)).toBe(false);
    expect(shouldClearAskOnEscape({ key: 'Escape', shiftKey: true }, true)).toBe(false);
    expect(shouldClearAskOnEscape({ key: 'Escape', isComposing: true }, true)).toBe(false);
    expect(shouldClearAskOnEscape({ key: 'Escape', keyCode: 229 }, true)).toBe(false);

    expect(getAskCharCountState('a'.repeat(100), ASK_QUESTION_MAX)).toMatchObject({ visible: false, nearLimit: false, atLimit: false, remaining: 200 });
    expect(getAskCharCountState('a'.repeat(225), ASK_QUESTION_MAX)).toMatchObject({ visible: true, nearLimit: false, atLimit: false, remaining: 75 });
    expect(getAskCharCountState('a'.repeat(270), ASK_QUESTION_MAX)).toMatchObject({ visible: true, nearLimit: true, atLimit: false, remaining: 30 });
    expect(getAskCharCountState('a'.repeat(300), ASK_QUESTION_MAX)).toMatchObject({ visible: true, nearLimit: true, atLimit: true, remaining: 0 });

    for (const scope of ASK_WORKBENCH_SCOPES) {
      expect(getAskStarters(scope).map((s) => s.id).sort()).toEqual([...ASK_STARTER_IDS].sort());
    }
    expect(getAskStarters('customer')[0]?.id).toBe('pricing');
    expect(getAskStarters('decisions')[0]?.id).toBe('decisions');
  });
});

describe('meeting-ask-workbench hardening (issue 10666)', () => {
  it('deep-freezes scope/starter constants and returns frozen empty array for unknown or prototype keys', () => {
    expect(Object.isFrozen(ASK_WORKBENCH_SCOPES)).toBe(true);
    expect(Object.isFrozen(ASK_STARTER_IDS)).toBe(true);
    for (const scope of ASK_WORKBENCH_SCOPES) {
      const starters = getAskStarters(scope);
      expect(Object.isFrozen(starters)).toBe(true);
      for (const spec of starters) {
        expect(Object.isFrozen(spec)).toBe(true);
      }
    }

    const badScopes: unknown[] = [
      'toString',
      'constructor',
      '__proto__',
      'valueOf',
      'hasOwnProperty',
      'unknown',
      '',
      null,
      undefined,
      42,
      { toString: () => 'all' },
    ];
    for (const bad of badScopes) {
      const result = getAskStarters(bad as never);
      expect(result).toEqual([]);
      expect(Object.isFrozen(result)).toBe(true);
    }
  });

  it('strips zero-width/format, Unicode tags, lone surrogates, bidi, controls, and UUIDs while normalizing Vietnamese NFD to NFC', () => {
    expect(sanitizeAskCopyText(null)).toBe('');
    expect(sanitizeAskCopyText(undefined)).toBe('');
    expect(sanitizeAskCopyText(123 as never)).toBe('');
    expect(sanitizeAskCopyText({} as never)).toBe('');

    // Invisible-only, lone-surrogate-only, and tag-only inputs collapse to empty string.
    expect(sanitizeAskCopyText('\u200B\u200C\u200D\u2060\uFEFF\u00AD\u034F\u180E\u2800\u3164\uFFA0')).toBe('');
    expect(sanitizeAskCopyText('\u061C\u200E\u200F\u202E\u2066\u2069')).toBe('');
    expect(sanitizeAskCopyText('\u0000\u0007\u001B\u007F\u009F')).toBe('');
    expect(sanitizeAskCopyText('\uDC00\uDFFF\uD800\uDBFF')).toBe('');
    expect(sanitizeAskCopyText('\uD800 \uDFFF \uDC00 \uDBFF')).toBe('');
    expect(sanitizeAskCopyText('\u{E0001}\u{E0041}\u{E007F}')).toBe('');

    // Vietnamese NFD -> NFC, obfuscated UUID scrubbing, valid astral emoji preserved, line-breaks collapsed.
    const nfd = 'Ho\u0323p ba\u0301o gia\u0301 Tie\u0302\u0301ng Vie\u0323\u0302t';
    const obfuscatedUuid = `00000000-0000-\u200B4000-8000-000000009871`;
    const dirty = `\uFEFF${nfd}\u200B\u{E0041}\uD800\u0085chốt\u20288%\u202E (${obfuscatedUuid}) 😀`;
    const clean = sanitizeAskCopyText(dirty);
    expect(clean).toBe('Họp báo giá Tiếng Việt chốt 8% 😀');
    expect(clean).toBe(clean.normalize('NFC'));
    expect(clean).not.toContain('\u200B');
    expect(clean).not.toContain('\uD800');
    expect(clean).not.toContain('\u{E0041}');
  });

  it('clamps formatAskClock upper bound and validates strict Gregorian dates in defaultFormatDate', () => {
    expect(ASK_CLOCK_MAX_SECONDS).toBe(359_999);
    expect(formatAskClock(0)).toBe('0:00');
    expect(formatAskClock(-10)).toBe('0:00');
    expect(formatAskClock(Number.NaN)).toBe('0:00');
    expect(formatAskClock(Number.POSITIVE_INFINITY)).toBe('0:00');
    expect(formatAskClock(Number.NEGATIVE_INFINITY)).toBe('0:00');
    expect(formatAskClock('120' as never)).toBe('0:00');
    expect(formatAskClock(359_999)).toBe('99:59:59');
    expect(formatAskClock(360_000)).toBe('99:59:59');
    expect(formatAskClock(9_999_999_999)).toBe('99:59:59');
    expect(formatAskClock(Number.MAX_SAFE_INTEGER)).toBe('99:59:59');

    // Valid Gregorian dates including leap years (2024, 2000) and ISO timestamps.
    expect(defaultFormatDate('2024-02-29')).toBe('2024-02-29');
    expect(defaultFormatDate('2024-02-29T10:30:00.000Z')).toBe('2024-02-29');
    expect(defaultFormatDate('2000-02-29T00:00:00+07:00')).toBe('2000-02-29');
    expect(defaultFormatDate('2026-12-01 09:00:00+07')).toBe('2026-12-01');
    expect(defaultFormatDate('  2026-04-30  ')).toBe('2026-04-30');

    // Impossible Gregorian dates, malformed strings, and non-strings return ''.
    const invalidDates: unknown[] = [
      '2026-02-30',
      '2026-02-30T00:00:00.000Z',
      '2025-02-29',
      '1900-02-29',
      '2026-04-31',
      '0000-01-01',
      '2026-00-10',
      '2026-13-01',
      '2026-12-00',
      '2026-12-01garbage',
      '2026-12-01T25:00:00Z',
      'not-a-date',
      '',
      '   ',
      null,
      undefined,
      20261201,
    ];
    for (const bad of invalidDates) {
      expect(defaultFormatDate(bad as never), String(bad)).toBe('');
    }

    // Default citation formatting omits impossible dates and keeps valid leap dates.
    const transcriptWithDates: AskAnswer = {
      state: 'answered',
      errorCode: null,
      sentences: [
        { text: 'Chốt giá.', sources: [0] },
        { text: 'Chốt lịch.', sources: [1] },
      ],
      sources: [
        sampleHit({ meetingTitle: 'Họp ngày lỗi', heldAt: '2026-02-30T00:00:00.000Z', startSeconds: 65 }),
        sampleHit({ meetingTitle: 'Họp năm nhuận', heldAt: '2024-02-29T02:00:00.000Z', startSeconds: 120 }),
      ],
      hits: [],
      dropped: 0,
    };
    expect(formatAskAnswerCopy(transcriptWithDates)).toBe(
      ['1. Chốt giá. (Họp ngày lỗi [1:05])', '2. Chốt lịch. (Họp năm nhuận, 2024-02-29 [2:00])'].join('\n'),
    );

    const decisionWithDates: DecisionAskAnswer = {
      state: 'answered',
      errorCode: null,
      sentences: [
        { text: 'Quyết định A.', sources: [0] },
        { text: 'Quyết định B.', sources: [1] },
      ],
      sources: [
        sampleDecisionRow({ meetingTitle: 'Họp A', heldAt: '2025-02-29T02:00:00.000Z' }),
        sampleDecisionRow({ meetingTitle: 'Họp B', heldAt: '2024-02-29T02:00:00.000Z' }),
      ],
      hits: [],
      dropped: 0,
    };
    expect(formatDecisionAskAnswerCopy(decisionWithDates)).toBe(
      ['1. Quyết định A. (Họp A)', '2. Quyết định B. (Họp B, 2024-02-29)'].join('\n'),
    );
  });

  it('fails closed on malformed answer shapes and ignores out-of-bounds, non-integer, or prototype citation indices', () => {
    expect(formatAskAnswerCopy(null)).toBe('');
    expect(formatAskAnswerCopy(undefined)).toBe('');
    expect(formatAskAnswerCopy('bad' as never)).toBe('');
    expect(formatAskAnswerCopy({ state: 'answered', sentences: null, sources: [] } as never)).toBe('');
    expect(formatAskAnswerCopy({ state: 'answered', sentences: 'bad', sources: [] } as never)).toBe('');

    expect(formatDecisionAskAnswerCopy(null)).toBe('');
    expect(formatDecisionAskAnswerCopy(undefined)).toBe('');
    expect(formatDecisionAskAnswerCopy({ state: 'answered', sentences: null, sources: [] } as never)).toBe('');

    const malformedAsk = {
      state: 'answered',
      errorCode: null,
      sentences: [
        null,
        { text: '\u200B\uD800', sources: [0] },
        {
          text: 'Chốt chiết khấu.',
          sources: ['toString', 'constructor', '0', -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 99, 0, 1],
        },
        { text: 'Không có mảng sources.', sources: 'not-array' },
      ],
      sources: [
        sampleHit({ meetingTitle: 'Họp chuẩn', heldAt: '2026-12-01T02:00:00.000Z', startSeconds: 90 }),
        sampleHit({ meetingTitle: 'Họp thiếu giờ', heldAt: '2026-12-02T02:00:00.000Z', startSeconds: Number.NaN }),
      ],
      hits: [],
      dropped: 0,
    } as unknown as AskAnswer;

    expect(formatAskAnswerCopy(malformedAsk, null)).toBe(
      [
        '1. Chốt chiết khấu. (Họp chuẩn, 2026-12-01 [1:30]; Họp thiếu giờ, 2026-12-02)',
        '2. Không có mảng sources.',
      ].join('\n'),
    );

    const malformedDecision = {
      state: 'answered',
      errorCode: null,
      sentences: [
        null,
        {
          text: 'Duyệt ngân sách.',
          sources: ['toString', 'constructor', -1, 0.5, Number.NaN, 5, 0],
        },
        { text: 'Ghi chú không nguồn.', sources: null },
      ],
      sources: [sampleDecisionRow({ meetingTitle: 'Họp ngân sách', heldAt: '2026-12-05T03:00:00.000Z' })],
      hits: [],
      dropped: 0,
    } as unknown as DecisionAskAnswer;

    expect(formatDecisionAskAnswerCopy(malformedDecision, null)).toBe(
      ['1. Duyệt ngân sách. (Họp ngân sách, 2026-12-05)', '2. Ghi chú không nguồn.'].join('\n'),
    );

    // Non-array answer.sources does not crash.
    const missingSources = {
      state: 'answered',
      errorCode: null,
      sentences: [{ text: 'Câu trả lời hợp lệ.', sources: [0] }],
      sources: null,
      hits: [],
      dropped: 0,
    } as unknown as AskAnswer;
    expect(formatAskAnswerCopy(missingSources)).toBe('1. Câu trả lời hợp lệ.');
    expect(formatDecisionAskAnswerCopy(missingSources as unknown as DecisionAskAnswer)).toBe('1. Câu trả lời hợp lệ.');
  });

  it('rejects non-string or invisible-only copyText input and keeps finally cleanup exception-safe', async () => {
    const writeText = vi.fn(async () => undefined);
    expect(await copyText(null, { clipboard: { writeText } })).toBe(false);
    expect(await copyText(undefined, { clipboard: { writeText } })).toBe(false);
    expect(await copyText(123 as never, { clipboard: { writeText } })).toBe(false);
    expect(await copyText('\u200B\u200C\uFEFF\u202E\uD800\u{E0001}', { clipboard: { writeText } })).toBe(false);
    expect(writeText).not.toHaveBeenCalled();

    const makeArea = () => ({
      value: '',
      setAttribute: vi.fn(),
      style: { position: '', left: '', top: '' },
      focus: vi.fn(),
      select: vi.fn(),
    });

    // removeChild throws, previousFocus.focus still runs and copy succeeds without rejecting.
    const prevFocus = vi.fn();
    expect(
      await copyText('Nội dung cần sao chép', {
        clipboard: undefined,
        document: {
          activeElement: { focus: prevFocus },
          createElement: () => makeArea(),
          body: {
            appendChild: () => undefined,
            removeChild: () => {
              throw new Error('detached node');
            },
          },
          execCommand: () => true,
        },
      }),
    ).toBe(true);
    expect(prevFocus).toHaveBeenCalledTimes(1);

    // Both removeChild and previousFocus.focus throw: still resolves to true, never rejects.
    expect(
      await copyText('Nội dung cần sao chép', {
        clipboard: undefined,
        document: {
          activeElement: {
            focus: () => {
              throw new Error('focus blocked');
            },
          },
          createElement: () => makeArea(),
          body: {
            appendChild: () => undefined,
            removeChild: () => {
              throw new Error('remove blocked');
            },
          },
          execCommand: () => true,
        },
      }),
    ).toBe(true);

    // execCommand throws AND both cleanup hooks throw: resolves to false, never rejects.
    expect(
      await copyText('Nội dung cần sao chép', {
        clipboard: undefined,
        document: {
          activeElement: {
            focus: () => {
              throw new Error('focus blocked');
            },
          },
          createElement: () => makeArea(),
          body: {
            appendChild: () => undefined,
            removeChild: () => {
              throw new Error('remove blocked');
            },
          },
          execCommand: () => {
            throw new Error('execCommand blocked');
          },
        },
      }),
    ).toBe(false);
  });

  it('handles nullish keyboard events and clamps NaN/Infinity/fractional/non-string inputs in getAskCharCountState', () => {
    expect(shouldSubmitAskShortcut(null)).toBe(false);
    expect(shouldSubmitAskShortcut(undefined)).toBe(false);
    expect(shouldSubmitAskShortcut('Enter' as never)).toBe(false);

    expect(shouldClearAskOnEscape(null, true)).toBe(false);
    expect(shouldClearAskOnEscape(undefined, true)).toBe(false);
    expect(shouldClearAskOnEscape('Escape' as never, true)).toBe(false);

    for (const badText of [null, undefined, 123, {}]) {
      expect(getAskCharCountState(badText as never)).toEqual({
        count: 0,
        max: ASK_QUESTION_MAX,
        remaining: ASK_QUESTION_MAX,
        visible: false,
        nearLimit: false,
        atLimit: false,
      });
    }

    for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -20, 0.5, '50', null]) {
      const stateVal = getAskCharCountState('hello', badMax as never);
      expect(stateVal).toEqual({
        count: 5,
        max: ASK_QUESTION_MAX,
        remaining: ASK_QUESTION_MAX - 5,
        visible: false,
        nearLimit: false,
        atLimit: false,
      });
      expect(Number.isFinite(stateVal.max)).toBe(true);
      expect(Number.isFinite(stateVal.remaining)).toBe(true);
    }

    expect(getAskCharCountState('hello', 10.9)).toEqual({
      count: 5,
      max: 10,
      remaining: 5,
      visible: false,
      nearLimit: false,
      atLimit: false,
    });
    expect(getAskCharCountState('abcdefghij', 10.9)).toEqual({
      count: 10,
      max: 10,
      remaining: 0,
      visible: true,
      nearLimit: true,
      atLimit: true,
    });
  });
});

describe('Ask Workbench StrictMode DOM, state isolation, copy & AI-off (issue 9875)', () => {
  const domHarness = createScopedDomHarness();
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    state.client.clear();
    state.askStatus = ON_STATUS;
    state.aiMeter = OK_METER;
    state.askCalls = [];
    state.askHandler = null;
    state.decisionAskCalls = [];
    state.decisionAskHandler = null;
    state.linesCalls = [];
    state.linesHandler = null;
    state.searchCalls = [];
    state.searchHandler = null;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await domHarness.teardownScopedDom();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function stubClipboard(writeText: (text: string) => Promise<void>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

  function mountStrict(initialNode: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={state.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {node}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
        await flushMicrotasks();
      });
    };
    return { container, root, render };
  }

  it('MeetingAskThis isolates state across meetingId changes, ignores late responses, copies with citations, and supports AI-off starters', async () => {
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    const jumped: number[] = [];
    const reqA = deferred<AskAnswer>();
    let callCount = 0;
    state.askHandler = async () => {
      callCount += 1;
      if (callCount === 1) return sampleAnswer('Chốt chiết khấu 8% ở cuộc họp A.', { meetingId: MEETING_A, startSeconds: 754 });
      return reqA.promise;
    };
    state.askStatus = UNPRICED_STATUS;
    state.aiMeter = LOW_METER;

    const { container, render } = mountStrict(
      <MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={(s) => jumped.push(s)} />,
      'vi',
    );
    await render();

    // Parity: tokens fallback + budgetLow indicator + >= 44px targets.
    expect(container.textContent).toContain('7400');
    const budgetNode = container.querySelector('[data-testid="ask-this-budget"]');
    expect(budgetNode?.textContent).toContain('10%');
    expect(budgetNode?.className).toContain('text-warning');
    expect(container.querySelector('[data-testid="ask-this-starter-pricing"]')?.className).toContain('max-md:min-h-11');

    // Click starter chip on Meeting A -> runs ask and displays Answer A + timestamp 12:34.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-starter-pricing"]'));
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(1);
    expect(state.askCalls[0]?.meetingId).toBe(MEETING_A);
    expect(container.querySelector('[data-testid="ask-this-answer"]')?.textContent).toContain('Chốt chiết khấu 8% ở cuộc họp A.');

    // Copy Answer A -> polite status updated.
    const copyBtn = container.querySelector('[data-testid="ask-this-copy"]');
    expect(copyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect((writeText.mock.calls[0] as unknown as [string])[0]).toContain('[12:34]');
    const statusNode = container.querySelector('[data-testid="ask-this-copy-status"]');
    expect(statusNode?.getAttribute('role')).toBe('status');
    expect(statusNode?.getAttribute('aria-live')).toBe('polite');
    expect(statusNode?.textContent).toBe(viMessages.meetings.askThis.workbench.copiedAnswerStatus);

    // Start a second slow request on Meeting A, then switch immediately to Meeting B.
    const textarea = container.querySelector('[data-testid="ask-this-input"]');
    await act(async () => {
      typeTextarea(textarea, 'Hạn giao hàng của cuộc họp A là ngày nào?');
    });
    await act(async () => {
      keyDown(textarea, { key: 'Enter', ctrlKey: true });
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(2);

    await render(<MeetingAskThis meetingId={MEETING_B} hasTranscript onJump={(s) => jumped.push(s)} />);
    expect((container.querySelector('[data-testid="ask-this-input"]') as FakeDomNode | null)?.value).toBe('');
    expect(container.querySelector('[data-testid="ask-this-answer"]')).toBeNull();
    expect(container.querySelector('[data-testid="ask-this-time"]')).toBeNull();

    // Late resolution of Meeting A's request must NEVER appear on Meeting B.
    await act(async () => {
      reqA.resolve(sampleAnswer('Câu trả lời trễ của họp A', { meetingId: MEETING_A, startSeconds: 999 }));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-this-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Câu trả lời trễ của họp A');
    expect(jumped).toEqual([]);

    // AI-off starter chip runs plain lines search on Meeting B without calling meetings.ask.ask.
    state.askStatus = { enabled: false, reason: 'paused', estimate: null };
    state.linesHandler = async () => ({
      lines: [sampleHit({ meetingId: MEETING_B, segmentId: SEG_B, startSeconds: 45, text: 'Rủi ro giao hàng trễ 2 ngày' })],
    });
    state.client.setQueryData(['meetings', 'ask', 'status', {}], state.askStatus);
    await render(<MeetingAskThis meetingId={MEETING_B} hasTranscript onJump={(s) => jumped.push(s)} />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-starter-blockers"]'));
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(2);
    expect(state.linesCalls.some((c) => c.meetingId === MEETING_B)).toBe(true);
    expect(container.querySelector('[data-testid="ask-this-plain"]')?.textContent).toContain('Rủi ro giao hàng trễ 2 ngày');
  });

  it('MeetingAskCustomer isolates state and window across kind/targetId changes, ignores stale async responses, and matches budget parity', async () => {
    const reqPartyA = deferred<AskAnswer>();
    let count = 0;
    state.askHandler = async () => {
      count += 1;
      if (count === 1) return sampleAnswer('Khách A yêu cầu thanh toán 30 ngày.');
      return reqPartyA.promise;
    };
    state.askStatus = UNPRICED_STATUS;
    state.aiMeter = LOW_METER;

    const { container, render } = mountStrict(<MeetingAskCustomer kind="party" targetId={PARTY_A} />, 'en');
    await render();

    expect(container.textContent).toContain('7400');
    expect(container.querySelector('[data-testid="ask-customer-budget"]')?.className).toContain('text-warning');
    expect(container.querySelector('[data-testid="ask-customer-window"]')?.className).toContain('max-md:min-h-11');

    // Change window to days30 and run starter chip for Party A.
    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="ask-customer-window"]'), 'days30');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-customer-starter-pricing"]'));
      await flushMicrotasks();
    });
    expect(state.askCalls[0]).toMatchObject({ target: { kind: 'party', targetId: PARTY_A }, window: 'days30' });
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')?.textContent).toContain('Khách A yêu cầu thanh toán 30 ngày.');

    // Fire a second slow request on Party A, then switch to Party B.
    const textarea = container.querySelector('[data-testid="ask-customer-input"]');
    await act(async () => {
      typeTextarea(textarea, 'What deadlines did Party A ask for?');
    });
    await act(async () => {
      keyDown(textarea, { key: 'Enter', metaKey: true });
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(2);

    await render(<MeetingAskCustomer kind="party" targetId={PARTY_B} />);
    expect((container.querySelector('[data-testid="ask-customer-input"]') as FakeDomNode | null)?.value).toBe('');
    expect((container.querySelector('[data-testid="ask-customer-window"]') as FakeDomNode | null)?.value).toBe('all');
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')).toBeNull();

    // Late Party A response must not leak onto Party B.
    await act(async () => {
      reqPartyA.resolve(sampleAnswer('Leaked Party A answer'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Leaked Party A answer');

    // Switching kind from party to deal also resets cleanly and supports AI-off starter plain search.
    state.askStatus = { enabled: false, reason: 'budget', estimate: null };
    state.linesHandler = async () => ({
      lines: [sampleHit({ text: 'Deal A blocker line' })],
    });
    state.client.setQueryData(['meetings', 'ask', 'status', {}], state.askStatus);
    await render(<MeetingAskCustomer kind="deal" targetId={DEAL_A} />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-customer-starter-blockers"]'));
      await flushMicrotasks();
    });
    expect(state.linesCalls.some((c) => (c.target as { kind?: string; targetId?: string } | undefined)?.targetId === DEAL_A)).toBe(true);
    expect(container.querySelector('[data-testid="ask-customer-plain"]')?.textContent).toContain('Deal A blocker line');
  });

  it('MeetingAsk ignores out-of-order responses, clears tooShort on edit, handles IME-safe shortcuts, clears plain on window change, and cleans up copy timer on unmount', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => Promise.reject(new Error('blocked')));
    stubClipboard(writeText);

    const firstReq = deferred<AskAnswer>();
    const secondReq = deferred<AskAnswer>();
    let n = 0;
    state.askHandler = async () => {
      n += 1;
      return n === 1 ? firstReq.promise : secondReq.promise;
    };

    const { container, render, root } = mountStrict(<MeetingAsk slug="acme" />, 'vi');
    await render();

    const textarea = container.querySelector('[data-testid="meeting-ask-input"]');
    const form = container.querySelector('[data-testid="meeting-ask"]')?.querySelector('form') ?? null;

    // Short question shows tooShort, editing clears tooShort immediately.
    await act(async () => {
      typeTextarea(textarea, 'ngắn');
    });
    await act(async () => {
      submitForm(form);
    });
    expect(container.textContent).toContain('6');
    await act(async () => {
      typeTextarea(textarea, 'Chiết khấu hợp đồng năm là bao nhiêu?');
    });
    expect(container.textContent).not.toContain('Hãy gõ ít nhất 6 ký tự');

    // IME composing Ctrl+Enter must NOT submit; IME composing Escape must NOT clear.
    await act(async () => {
      keyDown(textarea, { key: 'Enter', ctrlKey: true, isComposing: true });
      keyDown(textarea, { key: 'Escape', keyCode: 229 });
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(0);
    expect((textarea as FakeDomNode).value).toBe('Chiết khấu hợp đồng năm là bao nhiêu?');

    // Counter shows once >= 75% (225/300).
    expect(container.querySelector('[data-testid="meeting-ask-counter"]')).toBeNull();
    await act(async () => {
      typeTextarea(textarea, 'a'.repeat(230));
    });
    expect(container.querySelector('[data-testid="meeting-ask-counter"]')?.textContent).toContain('230/300');

    // Submit Req 1 via Ctrl+Enter, then Escape clears and submits Req 2: Req 2 wins even if Req 1 resolves last.
    await act(async () => {
      typeTextarea(textarea, 'Câu hỏi số một về chiết khấu?');
    });
    await act(async () => {
      keyDown(textarea, { key: 'Enter', ctrlKey: true });
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(1);

    await act(async () => {
      keyDown(textarea, { key: 'Escape' });
      await flushMicrotasks();
    });
    expect((textarea as FakeDomNode).value).toBe('');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-starter-decisions"]'));
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(2);

    await act(async () => {
      secondReq.resolve(sampleAnswer('Kết quả mới nhất số 2.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')?.textContent).toContain('Kết quả mới nhất số 2.');

    await act(async () => {
      firstReq.resolve(sampleAnswer('Kết quả cũ số 1 phải bị bỏ qua.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')?.textContent).toContain('Kết quả mới nhất số 2.');
    expect(container.textContent).not.toContain('Kết quả cũ số 1 phải bị bỏ qua.');

    // Copy failure announces via role="status" aria-live="polite" and unmount cleans up timer safely.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-copy"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-copy-status"]')?.textContent).toBe(
      viMessages.meetings.ask.workbench.copyAnswerFailed,
    );

    // Changing askWindow clears answer and plain state cleanly.
    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="meeting-ask-window"]'), 'days90');
    });
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')).toBeNull();

    // Unmount with active timers should never throw.
    await act(async () => {
      root.unmount();
      vi.advanceTimersByTime(5_000);
    });
    domHarness.setMountedRoot(null);
  });

  it('MeetingAsk starter chips trigger plain transcript search when AI is off', async () => {
    state.askStatus = { enabled: false, reason: 'off', estimate: null };
    state.searchHandler = async () => ({
      hits: [sampleHit({ text: 'Cam kết giao hàng trước thứ Sáu' })],
      hasMore: false,
      capped: false,
    });
    const { container, render } = mountStrict(<MeetingAsk slug="acme" />, 'vi');
    await render();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-starter-commitments"]'));
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(0);
    expect(state.searchCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="meeting-ask-plain"]')?.textContent).toContain('Cam kết giao hàng trước thứ Sáu');
  });

  it('MeetingDecisionsAsk guards stale scope responses, copies decision citations, clears tooShort on edit, and disables starters when blocked', async () => {
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    const slowScopeA = deferred<DecisionAskAnswer>();
    let n = 0;
    state.decisionAskHandler = async () => {
      n += 1;
      if (n === 1) return slowScopeA.promise;
      return sampleDecisionAnswer('Quyết định mới ở chuỗi B.', { meetingId: MEETING_B, seriesId: SERIES_B });
    };

    const filtersA = { seriesId: SERIES_A, dealId: '', projectId: '', from: '', to: '' };
    const filtersB = { seriesId: SERIES_B, dealId: '', projectId: '', from: '', to: '' };
    const { container, render } = mountStrict(<MeetingDecisionsAsk slug="acme" filters={filtersA} />, 'vi');
    await render();

    const textarea = container.querySelector('[data-testid="decision-ask-input"]');
    await act(async () => {
      typeTextarea(textarea, 'abc');
    });
    await act(async () => {
      keyDown(textarea, { key: 'Enter', ctrlKey: true });
    });
    expect(container.textContent).toContain('6');
    await act(async () => {
      typeTextarea(textarea, 'Quyết định chiết khấu ở chuỗi A?');
    });
    expect(container.textContent).not.toContain('Hãy gõ ít nhất 6 ký tự');

    // Submit on Scope A, then switch to Scope B before Scope A resolves.
    await act(async () => {
      keyDown(textarea, { key: 'Enter', ctrlKey: true });
      await flushMicrotasks();
    });
    expect(state.decisionAskCalls).toHaveLength(1);

    await render(<MeetingDecisionsAsk slug="acme" filters={filtersB} />);
    await act(async () => {
      slowScopeA.resolve(sampleDecisionAnswer('Quyết định cũ của chuỗi A không được lộ.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="decision-ask-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Quyết định cũ của chuỗi A không được lộ.');

    // Click starter chip on Scope B -> gets Scope B answer -> copy decision answer with citations.
    const starterBtn = container.querySelector('[data-testid="decision-ask-starter-decisions"]');
    expect(starterBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(starterBtn);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="decision-ask-answer"]')?.textContent).toContain('Quyết định mới ở chuỗi B.');

    const copyBtn = container.querySelector('[data-testid="decision-ask-copy"]');
    expect(copyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect((writeText.mock.calls[0] as unknown as [string])[0]).toContain('Quyết định mới ở chuỗi B.');
    expect(container.querySelector('[data-testid="decision-ask-copy-status"]')?.textContent).toBe(
      viMessages.meetings.decisions.ask.workbench.copiedAnswerStatus,
    );

    // Blocked (paused) disables starter chips.
    state.askStatus = { enabled: false, reason: 'paused', estimate: null };
    state.client.setQueryData(['meetings', 'ask', 'status', {}], state.askStatus);
    await render(<MeetingDecisionsAsk slug="acme" filters={filtersB} />);
    expect((container.querySelector('[data-testid="decision-ask-starter-pricing"]') as FakeDomNode | null)?.disabled).toBe(true);
  });

  it('AskResult, AskThisResult, and DecisionAskResult reset copy feedback cleanly when answer prop changes', async () => {
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    const a1 = sampleAnswer('Câu trả lời 1.');
    const a2 = sampleAnswer('Câu trả lời 2.');
    const { container, render } = mountStrict(<AskResult slug="acme" answer={a1} typed="" />, 'en');
    await render();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-copy"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-copy-status"]')?.textContent).toBe(
      en.meetings.ask.workbench.copiedAnswerStatus,
    );
    await render(<AskResult slug="acme" answer={a2} typed="" />);
    expect(container.querySelector('[data-testid="meeting-ask-copy-status"]')?.textContent).toBe('');

    const d1 = sampleDecisionAnswer('Decision 1.');
    const d2 = sampleDecisionAnswer('Decision 2.');
    await render(<DecisionAskResult slug="acme" answer={d1} />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="decision-ask-copy"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="decision-ask-copy-status"]')?.textContent).toBe(
      en.meetings.decisions.ask.workbench.copiedAnswerStatus,
    );
    await render(<DecisionAskResult slug="acme" answer={d2} />);
    expect(container.querySelector('[data-testid="decision-ask-copy-status"]')?.textContent).toBe('');

    await render(<AskThisResult answer={a1} onJump={() => undefined} />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-copy"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-this-copy-status"]')?.textContent).toBe(
      en.meetings.askThis.workbench.copiedAnswerStatus,
    );
    await render(<AskThisResult answer={a2} onJump={() => undefined} />);
    expect(container.querySelector('[data-testid="ask-this-copy-status"]')?.textContent).toBe('');
  });
});

describe('Ask Workbench i18n parity & copy guardrails (issue 9875)', () => {
  it('maintains 100% EN/VI key parity across all 4 workbench sub-objects and satisfies brand/copy constraints', () => {
    const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['meetings.ask.workbench', en.meetings.ask.workbench, viMessages.meetings.ask.workbench],
      ['meetings.askThis.workbench', en.meetings.askThis.workbench, viMessages.meetings.askThis.workbench],
      ['meetings.askCustomer.workbench', en.meetings.askCustomer.workbench, viMessages.meetings.askCustomer.workbench],
      ['meetings.decisions.ask.workbench', en.meetings.decisions.ask.workbench, viMessages.meetings.decisions.ask.workbench],
    ];

    const forbidden = new RegExp(
      [
        ['assist', 'ant'].join(''),
        ['trợ', ' lý'].join(''),
        `\\b${['Cro', 've'].join('')}\\b`,
        '\\{(?:gm|finance|sales|marketing|system)\\}',
        '(?<![\\p{L}\\p{N}_])(?:Vy|Ly|Dy|Uy|Hy)(?![\\p{L}\\p{N}_])',
        '\\u2014',
      ].join('|'),
      'iu',
    );

    for (const [name, enObj, viObj] of pairs) {
      const enEntries = flattenMessages(enObj).sort(([a], [b]) => a.localeCompare(b));
      const viEntries = flattenMessages(viObj).sort(([a], [b]) => a.localeCompare(b));
      expect(enEntries.map(([k]) => k), name).toEqual(viEntries.map(([k]) => k));
      for (const [key, value] of enEntries) {
        expect(value.trim(), `${name}.${key} (en)`).not.toBe('');
        expect(value, `${name}.${key} (en)`).not.toMatch(forbidden);
      }
      for (const [key, value] of viEntries) {
        expect(value.trim(), `${name}.${key} (vi)`).not.toBe('');
        expect(value.length, `${name}.${key} (vi) <= 140`).toBeLessThanOrEqual(140);
        expect(value, `${name}.${key} (vi)`).not.toMatch(forbidden);
      }

      const enStarters = enObj.starters as Record<AskStarterId, { label: string; question: string }>;
      const viStarters = viObj.starters as Record<AskStarterId, { label: string; question: string }>;
      for (const id of ASK_STARTER_IDS) {
        for (const [locale, starter] of [
          ['en', enStarters[id]],
          ['vi', viStarters[id]],
        ] as const) {
          expect(starter.label.trim(), `${name}.${id} (${locale}) label`).not.toBe('');
          const q = starter.question.trim();
          expect(q.length, `${name}.${id} (${locale}) min`).toBeGreaterThanOrEqual(ASK_QUESTION_MIN);
          expect(q.length, `${name}.${id} (${locale}) max`).toBeLessThanOrEqual(ASK_QUESTION_MAX);
          expect(askKeywords(q, 3).length, `${name}.${id} (${locale}) keywords`).toBeGreaterThan(0);
        }
      }
    }
  });
});
