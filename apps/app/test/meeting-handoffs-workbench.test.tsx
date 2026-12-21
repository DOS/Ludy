// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, cross-meeting state-isolation, clipboard fallback, accessibility, and VI/EN parity tests
// for the Operational Handoffs & Decision-Conflict Triage Workbench (#9859):
// MeetingDealUpdate, MeetingDecisionConflict, MeetingPayPromise, MeetingPortalUpdate, MeetingProcedure.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEAL_UPDATE_NOTE_MAX,
  DEAL_UPDATE_STEP_MAX,
  MEETING_PORTAL_UPDATE_BODY_MAX,
  MEETING_PORTAL_UPDATE_TITLE_MAX,
  type DealUpdateAnswer,
  type DealUpdateStatus,
  type DecisionConflictAnswer,
  type MeetingPortalUpdateSource,
  type PayPromiseCheckOutput,
  type PayPromiseVyAnswer,
  type ProcedureAnswer,
  type ProcedureSaved,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { clock } from '../src/components/meeting-transcript.tsx';
import {
  copyHandoffText,
  countPortalDraftStats,
  describePayPromisePauseEffect,
  filterIndexedConflicts,
  filterProcedureSteps,
  formatDealUpdatePlainText,
  formatDecisionConflictsPlainText,
  formatHandoffDay,
  formatPayPromisePlainText,
  formatPortalUpdatePlainText,
  formatProcedurePlainText,
  getCharLimitStatus,
  sanitizeHandoffInline,
  sanitizeHandoffMultiline,
  summarizeConflictReview,
  summarizeProcedureSteps,
} from '../src/lib/meeting-handoffs-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const M1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01';
const M2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a02';
const DEAL_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a11';
const DEAL_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a12';
const PARTY_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a21';
const PARTY_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a22';
const PARTY_3 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a23';
const PROJECT_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a31';
const LINK_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a41';
const RUN_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a51';
const NOTE_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a61';

const rpcState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'meetings', 'finance', 'projects', 'notes'] as string[],
  dealPropose: vi.fn<(input: { meetingId: string }) => Promise<DealUpdateAnswer>>(),
  dealConfirm: vi.fn<(input: Record<string, unknown>) => Promise<{ dealId: string; taskId: string; noteSaved: boolean; remindersClosed: number }>>(),
  conflictCheck: vi.fn<(input: { meetingId: string }) => Promise<DecisionConflictAnswer>>(),
  payPromiseVy: vi.fn<(input: { meetingId: string }) => Promise<PayPromiseVyAnswer>>(),
  payReminderSet: vi.fn<(input: { partyId: string; pausedUntil: string; keepLongerPausedUntil?: boolean }) => Promise<{ pausedUntil: string | null }>>(),
  portalSaveDraft: vi.fn<(input: Record<string, unknown>) => Promise<{ update: { id: string } }>>(),
  procedurePropose: vi.fn<(input: { meetingId: string }) => Promise<ProcedureAnswer>>(),
  procedureSave: vi.fn<(input: { meetingId: string; runId: string }) => Promise<ProcedureSaved>>(),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: rpcState.modules }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    Link: ({
      children,
      to,
      params,
      search: _search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, unknown>;
    }) => createElement('a', { href: `${to}?${new URLSearchParams(params ?? {}).toString()}`, ...rest }, children),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    aiAmount: (v: string) => v,
    number: (n: number) => String(n),
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                const cached = rpcState.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${path.join('.')}`));
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: { onSuccess?: (res: unknown, vars: unknown) => void } = {}) => ({
            mutationFn: (vars: unknown) => {
              const route = path.join('.');
              if (route === 'paymentReminders.customer.set') {
                return rpcState.payReminderSet(vars as { partyId: string; pausedUntil: string; keepLongerPausedUntil?: boolean });
              }
              return Promise.reject(new Error(`unexpected mutation: ${route}`));
            },
            ...opts,
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.dealUpdate.propose') return rpcState.dealPropose;
          if (route === 'meetings.dealUpdate.confirm') return rpcState.dealConfirm;
          if (route === 'meetings.decisionConflict.check') return rpcState.conflictCheck;
          if (route === 'meetings.payPromise.vy') return rpcState.payPromiseVy;
          if (route === 'projects.portal.updateSaveDraft') return rpcState.portalSaveDraft;
          if (route === 'meetings.procedure.propose') return rpcState.procedurePropose;
          if (route === 'meetings.procedure.save') return rpcState.procedureSave;
          return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: rpcState.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingDealUpdate } = await import('../src/components/meeting-deal-update.tsx');
const { MeetingDecisionConflict, DecisionConflictResult } = await import('../src/components/meeting-decision-conflict.tsx');
const { MeetingPayPromise } = await import('../src/components/meeting-pay-promise.tsx');
const { MeetingPortalUpdate } = await import('../src/components/meeting-portal-update.tsx');
const { MeetingProcedure, ProcedureResult } = await import('../src/components/meeting-procedure.tsx');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected input/textarea node');
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected select node');
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function setCheckboxInLabel(label: FakeDomNode | null | undefined, checked: boolean): void {
  if (!label) throw new Error('Expected checkbox label');
  const input = label.querySelectorAll('input').find((el) => el.type === 'checkbox');
  if (!input) throw new Error('Expected hidden checkbox input inside label');
  input.checked = checked;
  input.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('meeting-handoffs-workbench pure helpers (#9859)', () => {
  it('sanitizes control and bidi characters in inline and multiline strings', () => {
    expect(sanitizeHandoffInline('  Hello\t\u202Eworld\u0007\nnext  ')).toBe('Hello world next');
    expect(sanitizeHandoffMultiline('Line 1\u2066  \r\nLine 2\u0000\n\nLine 3\t')).toBe('Line 1\nLine 2\n\nLine 3');
    expect(formatHandoffDay('2026-12-20')).toBe('20/12/2026');
    expect(formatHandoffDay('custom\u202Edate')).toBe('customdate');
  });

  it('computes deterministic character-limit status and portal draft stats', () => {
    expect(getCharLimitStatus('abc', 160)).toEqual({
      used: 3,
      max: 160,
      remaining: 157,
      nearLimit: false,
      atLimit: false,
    });
    expect(getCharLimitStatus('a'.repeat(136), 160)).toEqual({
      used: 136,
      max: 160,
      remaining: 24,
      nearLimit: true,
      atLimit: false,
    });
    expect(getCharLimitStatus('a'.repeat(160), 160)).toEqual({
      used: 160,
      max: 160,
      remaining: 0,
      nearLimit: true,
      atLimit: true,
    });

    expect(countPortalDraftStats('')).toEqual({ lines: 0, words: 0, chars: 0 });
    expect(countPortalDraftStats('Dòng một\n- Dòng hai ba')).toEqual({ lines: 2, words: 6, chars: 22 });
  });

  it('formats Deal Update, Decision Conflict, Payment Promise, Portal Update, and Procedure plain text', () => {
    const dealText = formatDealUpdatePlainText({
      dealTitle: 'Hợp đồng \u202ECà phê',
      dealStage: 'Đàm phán',
      step: 'Gửi báo giá cuối',
      dueOn: '2026-12-25',
      dueItem: 'Báo giá Q4',
      note: 'Khách đồng ý điều khoản.\nGiao hàng 2 đợt.',
      labels: { heading: 'Cập nhật cơ hội', deal: 'Cơ hội', step: 'Bước tiếp theo', due: 'Hạn', note: 'Ghi chú' },
    });
    expect(dealText).toContain('Cơ hội: Hợp đồng Cà phê (Đàm phán)');
    expect(dealText).toContain('Bước tiếp theo: Gửi báo giá cuối');
    expect(dealText).toContain('Hạn: 25/12/2026 (Báo giá Q4)');
    expect(dealText).toContain('Ghi chú:\nKhách đồng ý điều khoản.\nGiao hàng 2 đợt.');
    expect(dealText).not.toContain('\u202E');
    expect(
      formatDealUpdatePlainText({
        dealTitle: 'Deal',
        step: '   ',
        note: '',
        labels: { heading: 'H', deal: 'D', step: 'S', due: 'Due', note: 'N' },
      }),
    ).toBe('');

    const conflicts = [
      { draft: 'Giá sỉ từ 100 cái.\u202E', earlier: 'Giá sỉ từ 50 cái.', earlierMeetingId: M1, earlierHeldOn: '2026-11-20', why: 'Đổi ngưỡng sỉ.' },
      { draft: 'Thanh toán 30 ngày.', earlier: 'Thanh toán 15 ngày.', earlierMeetingId: M2, earlierHeldOn: '2026-11-27', why: 'Đổi hạn thanh toán.' },
    ];
    expect(summarizeConflictReview(2, new Set([0, 99, -1]))).toEqual({
      reviewed: 1,
      total: 2,
      unreviewed: 1,
      allReviewed: false,
    });
    const unreviewed = filterIndexedConflicts(conflicts, new Set([0]), 'unreviewed');
    expect(unreviewed).toHaveLength(1);
    expect(unreviewed[0]?.index).toBe(1);

    const conflictText = formatDecisionConflictsPlainText({
      conflicts,
      labels: { heading: 'Quyết định có thể mâu thuẫn', draft: 'Bản nháp này:', earlier: (d) => `Trước đó (${d}):`, reason: 'Lý do' },
    });
    expect(conflictText).toContain('1. Bản nháp này: Giá sỉ từ 100 cái.');
    expect(conflictText).toContain('Trước đó (2026-11-20): Giá sỉ từ 50 cái.');
    expect(conflictText).toContain('Lý do: Đổi ngưỡng sỉ.');
    expect(conflictText).not.toContain('\u202E');

    expect(describePayPromisePauseEffect(undefined, '2026-12-20').kind).toBe('no_customer');
    expect(describePayPromisePauseEffect({ pausedUntil: null }, '2026-12-20').kind).toBe('new_pause');
    expect(describePayPromisePauseEffect({ pausedUntil: '2026-12-15' }, '2026-12-20').kind).toBe('extends_pause');
    expect(describePayPromisePauseEffect({ pausedUntil: '2026-12-25' }, '2026-12-20').kind).toBe('already_covered');

    const payText = formatPayPromisePlainText({
      customerName: 'Công ty Hoa Mai',
      promisedOn: '2026-12-20',
      citedLine: 'Khách hẹn trả vào 20/12/2026\u202E',
      labels: { heading: 'Khách hẹn trả', customer: 'Khách hàng', promisedDate: 'Ngày hẹn', cited: 'Trích dẫn' },
    });
    expect(payText).toContain('Khách hàng: Công ty Hoa Mai');
    expect(payText).toContain('Ngày hẹn: 20/12/2026');
    expect(payText).toContain('Trích dẫn: Khách hẹn trả vào 20/12/2026');
    expect(payText).not.toContain('\u202E');

    expect(formatPortalUpdatePlainText({ title: 'Tiêu đề\u202E', bodyMd: 'Dòng 1\r\nDòng 2' })).toBe('Tiêu đề\n\nDòng 1\nDòng 2');
    expect(formatPortalUpdatePlainText({ title: '  ', bodyMd: '' })).toBe('');

    const steps = [
      { text: 'Lập báo giá.', who: 'Lan', cites: [15] },
      { text: 'Duyệt giá.', who: 'Nam', cites: [65, 3725] },
      { text: 'Gửi khách.', who: 'Lan', cites: [120] },
    ];
    expect(summarizeProcedureSteps(steps)).toEqual({
      totalSteps: 3,
      speakers: [
        { who: 'Lan', count: 2 },
        { who: 'Nam', count: 1 },
      ],
    });
    const namOnly = filterProcedureSteps(steps, 'Nam');
    expect(namOnly.map((s) => s.stepNumber)).toEqual([2]);
    const procText = formatProcedurePlainText({
      title: 'Quy trình báo giá',
      steps: namOnly,
      formatTime: clock,
      labels: { doneBy: (who) => `Người làm: ${who}` },
    });
    expect(procText).toBe('Quy trình báo giá\n\n2. Duyệt giá. (Người làm: Nam | [1:05] [1:02:05])');
  });

  it('copyHandoffText rejects blank text and falls back to execCommand when Clipboard API fails', async () => {
    expect(await copyHandoffText('   ')).toBe(false);

    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    try {
      const writeText = vi.fn().mockRejectedValue(new Error('denied'));
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText } } });
      const execCommand = vi.fn().mockReturnValue(true);
      const removed: unknown[] = [];
      const fakeArea = {
        value: '',
        style: {} as Record<string, string>,
        setAttribute: vi.fn(),
        focus: vi.fn(),
        select: vi.fn(),
      };
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          createElement: () => fakeArea,
          body: { appendChild: vi.fn(), removeChild: (el: unknown) => removed.push(el) },
          execCommand,
        },
      });
      const ok = await copyHandoffText('Handoff memo');
      expect(ok).toBe(true);
      expect(writeText).toHaveBeenCalledWith('Handoff memo');
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(fakeArea.value).toBe('Handoff memo');
      expect(removed).toEqual([fakeArea]);
    } finally {
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
      else Reflect.deleteProperty(globalThis, 'navigator');
      if (origDoc) Object.defineProperty(globalThis, 'document', origDoc);
      else Reflect.deleteProperty(globalThis, 'document');
    }
  });
});

describe('meeting-handoffs-workbench hardening (#10617)', () => {
  it('guards non-string inputs, normalizes lone UTF-16 surrogates, and converts vertical/Unicode separators cleanly', () => {
    expect(sanitizeHandoffInline(null)).toBe('');
    expect(sanitizeHandoffInline(undefined)).toBe('');
    expect(sanitizeHandoffInline(123 as unknown as string)).toBe('');
    expect(sanitizeHandoffInline({} as unknown as string)).toBe('');
    expect(sanitizeHandoffMultiline(null)).toBe('');
    expect(sanitizeHandoffMultiline(undefined)).toBe('');
    expect(sanitizeHandoffMultiline(456 as unknown as string)).toBe('');
    expect(countPortalDraftStats(null as unknown as string)).toEqual({ lines: 0, words: 0, chars: 0 });

    const surrogateInput = 'Start \uD800 mid \uDC00 rev \uDC00\uD800 ok \uD83D\uDE80 \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67';
    const inlineSurrogate = sanitizeHandoffInline(surrogateInput);
    expect(inlineSurrogate.isWellFormed()).toBe(true);
    expect(inlineSurrogate).toBe('Start \uFFFD mid \uFFFD rev \uFFFD\uFFFD ok \uD83D\uDE80 \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67');

    const multilineSurrogate = sanitizeHandoffMultiline('LineA\uD800\nLineB\uDC00');
    expect(multilineSurrogate.isWellFormed()).toBe(true);
    expect(multilineSurrogate).toBe('LineA\uFFFD\nLineB\uFFFD');

    const withSeparators = 'One\u000BTwo\u000CThree\u0085Four\u2028Five\u2029Six';
    expect(sanitizeHandoffInline(withSeparators)).toBe('One Two Three Four Five Six');
    expect(sanitizeHandoffMultiline(withSeparators)).toBe('One\nTwo\nThree\nFour\nFive\nSix');
    expect(sanitizeHandoffMultiline('Alpha  \u2028Beta\t\u2029Gamma')).toBe('Alpha\nBeta\nGamma');
  });

  it('validates strict Gregorian calendar dates including year < 100 and treats blank/invalid pausedUntil as null', () => {
    expect(formatHandoffDay('2024-02-29')).toBe('29/02/2024');
    expect(formatHandoffDay('2000-02-29')).toBe('29/02/2000');
    expect(formatHandoffDay('0004-02-29')).toBe('29/02/0004');
    expect(formatHandoffDay('2026-02-31')).toBe('');
    expect(formatHandoffDay('2026-02-29')).toBe('');
    expect(formatHandoffDay('2026-04-31')).toBe('');
    expect(formatHandoffDay('1900-02-29')).toBe('');
    expect(formatHandoffDay('0001-02-29')).toBe('');
    expect(formatHandoffDay('0000-01-01')).toBe('');
    expect(formatHandoffDay('2026-13-01')).toBe('');
    expect(formatHandoffDay('2026-00-10')).toBe('');
    expect(formatHandoffDay('custom\u202Edate')).toBe('customdate');

    expect(describePayPromisePauseEffect({ pausedUntil: '' }, '2026-12-20')).toEqual({
      kind: 'new_pause',
      currentPausedUntil: null,
      targetPausedUntil: '2026-12-20',
    });
    expect(describePayPromisePauseEffect({ pausedUntil: '   ' }, '2026-12-20')).toEqual({
      kind: 'new_pause',
      currentPausedUntil: null,
      targetPausedUntil: '2026-12-20',
    });
    expect(describePayPromisePauseEffect({ pausedUntil: '2026-02-31' }, '2026-12-20')).toEqual({
      kind: 'new_pause',
      currentPausedUntil: null,
      targetPausedUntil: '2026-12-20',
    });
    expect(describePayPromisePauseEffect({ pausedUntil: ' 2026-12-25 ' }, ' 2026-12-20 ')).toEqual({
      kind: 'already_covered',
      currentPausedUntil: '2026-12-25',
      targetPausedUntil: '2026-12-20',
    });
    expect(describePayPromisePauseEffect({ pausedUntil: '2026-12-20' }, '2026-12-20')).toEqual({
      kind: 'already_covered',
      currentPausedUntil: '2026-12-20',
      targetPausedUntil: '2026-12-20',
    });
    expect(describePayPromisePauseEffect({ pausedUntil: ' 2026-12-15 ' }, ' 2026-12-20 ')).toEqual({
      kind: 'extends_pause',
      currentPausedUntil: '2026-12-15',
      targetPausedUntil: '2026-12-20',
    });
    expect(describePayPromisePauseEffect({ pausedUntil: '2026-12-15' }, '2026-02-31')).toEqual({
      kind: 'already_covered',
      currentPausedUntil: '2026-12-15',
      targetPausedUntil: '',
    });
    expect(describePayPromisePauseEffect(undefined, '2026-02-31')).toEqual({
      kind: 'no_customer',
      currentPausedUntil: null,
      targetPausedUntil: '',
    });
  });

  it('guards non-finite numeric bounds in getCharLimitStatus and summarizeConflictReview', () => {
    expect(getCharLimitStatus('abc', Number.NaN)).toEqual({
      used: 3,
      max: 0,
      remaining: 0,
      nearLimit: false,
      atLimit: false,
    });
    expect(getCharLimitStatus('abc', Number.POSITIVE_INFINITY)).toEqual({
      used: 3,
      max: 0,
      remaining: 0,
      nearLimit: false,
      atLimit: false,
    });
    expect(getCharLimitStatus('abc', Number.NEGATIVE_INFINITY)).toEqual({
      used: 3,
      max: 0,
      remaining: 0,
      nearLimit: false,
      atLimit: false,
    });
    expect(getCharLimitStatus('a'.repeat(85), 100, Number.NaN)).toEqual({
      used: 85,
      max: 100,
      remaining: 15,
      nearLimit: true,
      atLimit: false,
    });
    expect(getCharLimitStatus('a'.repeat(84), 100, Number.POSITIVE_INFINITY)).toEqual({
      used: 84,
      max: 100,
      remaining: 16,
      nearLimit: false,
      atLimit: false,
    });
    expect(getCharLimitStatus('', 100, -0.5)).toEqual({
      used: 0,
      max: 100,
      remaining: 100,
      nearLimit: true,
      atLimit: false,
    });
    expect(getCharLimitStatus('a'.repeat(99), 100, 1.5)).toEqual({
      used: 99,
      max: 100,
      remaining: 1,
      nearLimit: false,
      atLimit: false,
    });
    expect(getCharLimitStatus(null as unknown as string, 50)).toEqual({
      used: 0,
      max: 50,
      remaining: 50,
      nearLimit: false,
      atLimit: false,
    });

    for (const badTotal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3]) {
      expect(summarizeConflictReview(badTotal, new Set([0, 1]))).toEqual({
        reviewed: 0,
        total: 0,
        unreviewed: 0,
        allReviewed: false,
      });
    }
  });

  it('merges NFC/NFD Vietnamese speakers, filters malformed procedure cites, and skips empty conflict/deal artifacts', () => {
    const nfcName = 'Nguyễn Văn Anh'.normalize('NFC');
    const nfdName = 'Nguyễn Văn Anh'.normalize('NFD');
    const steps = [
      { text: 'Bước 1.', who: nfcName, cites: [10] },
      { text: 'Bước 2.', who: `  ${nfdName.replace(' ', '  \u202E ')}  `, cites: [Number.NaN, -5, Number.POSITIVE_INFINITY, 65] },
      { text: 'Bước 3.', who: null, cites: [120] },
    ];
    expect(summarizeProcedureSteps(steps)).toEqual({
      totalSteps: 3,
      speakers: [{ who: nfcName, count: 2 }],
    });
    expect(filterProcedureSteps(steps, nfdName).map((s) => s.stepNumber)).toEqual([1, 2]);
    expect(filterProcedureSteps(steps, ` ${nfcName}\u202E `).map((s) => s.stepNumber)).toEqual([1, 2]);
    expect(filterProcedureSteps(steps, '   \u202E  ')).toEqual([]);
    expect(filterProcedureSteps(steps, null).map((s) => s.stepNumber)).toEqual([1, 2, 3]);

    const formatTimeSpy = vi.fn((sec: number) => (sec === 120 ? '   \u202E ' : clock(sec)));
    const procText = formatProcedurePlainText({
      title: 'SOP kiểm tra',
      steps: filterProcedureSteps(steps, null),
      formatTime: formatTimeSpy,
      labels: { doneBy: (who) => `Người làm: ${who}` },
    });
    expect(formatTimeSpy).toHaveBeenCalledTimes(3);
    expect(formatTimeSpy).not.toHaveBeenCalledWith(Number.NaN);
    expect(formatTimeSpy).not.toHaveBeenCalledWith(-5);
    expect(formatTimeSpy).not.toHaveBeenCalledWith(Number.POSITIVE_INFINITY);
    expect(procText).toBe(
      `SOP kiểm tra\n\n1. Bước 1. (Người làm: ${nfcName} | [0:10])\n2. Bước 2. (Người làm: ${nfcName} | [1:05])\n3. Bước 3.`,
    );
    expect(procText).not.toContain('[]');

    // Empty conflict rows are omitted completely; valid rows renumber starting at 1.
    expect(
      formatDecisionConflictsPlainText({
        conflicts: [
          { draft: '  \u202E ', earlier: '\u0007', earlierMeetingId: M1, earlierHeldOn: '2026-11-20', why: '   ' },
        ],
        labels: { heading: 'Conflicts', draft: 'Draft:', earlier: (d) => `Earlier (${d}):`, reason: 'Reason' },
      }),
    ).toBe('');
    const mixedConflicts = formatDecisionConflictsPlainText({
      conflicts: [
        { draft: '   ', earlier: '\u202E', earlierMeetingId: M1, earlierHeldOn: '2026-11-20', why: '' },
        { draft: 'Net 30', earlier: 'Net 15', earlierMeetingId: M2, earlierHeldOn: '2026-11-25', why: 'Payment term changed' },
      ],
      labels: { heading: 'Conflicts', draft: 'Draft:', earlier: (d) => `Earlier (${d}):`, reason: 'Reason' },
    });
    expect(mixedConflicts).toBe(
      'Conflicts\n\n1. Draft: Net 30\n   Earlier (2026-11-25): Net 15\n   Reason: Payment term changed',
    );

    // Deal update skips fields with empty labels and impossible ISO due dates.
    const dealPartialLabels = formatDealUpdatePlainText({
      dealTitle: 'Deal A',
      step: 'Call buyer',
      dueOn: '2026-02-31',
      note: 'Confirm invoice',
      labels: { heading: 'Deal Update', deal: '   ', step: 'Next step', due: 'Due', note: '\u202E' },
    });
    expect(dealPartialLabels).toBe('Deal Update\nNext step: Call buyer');
    expect(dealPartialLabels).not.toContain(': Deal A');
    expect(dealPartialLabels).not.toContain('31/02/2026');
    expect(dealPartialLabels).not.toContain(':\nConfirm invoice');

    expect(
      formatDealUpdatePlainText({
        dealTitle: 'Deal A',
        step: 'Call buyer',
        note: 'Note',
        labels: { heading: 'Deal Update', deal: '', step: '', due: '', note: '' },
      }),
    ).toBe('');

    const payInvalidDate = formatPayPromisePlainText({
      customerName: 'Acme',
      promisedOn: '2026-02-31',
      citedLine: 'Will pay next week',
      labels: { heading: 'Promise', customer: '', promisedDate: 'Date', cited: 'Quote' },
    });
    expect(payInvalidDate).toBe('Promise\nQuote: Will pay next week');
    expect(payInvalidDate).not.toContain('31/02/2026');
    expect(payInvalidDate).not.toContain(': Acme');
  });

  it('copyHandoffText guards non-string input, restores document.activeElement, cleans up via parentNode, and isolates execCommand errors', async () => {
    expect(await copyHandoffText(null as unknown as string)).toBe(false);
    expect(await copyHandoffText(undefined as unknown as string)).toBe(false);
    expect(await copyHandoffText(123 as unknown as string)).toBe(false);

    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    try {
      const writeText = vi.fn().mockRejectedValue(new Error('denied'));
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText } } });

      const prevFocusFn = vi.fn();
      const previousActive = { focus: prevFocusFn, isConnected: true };
      const removedFromParent: unknown[] = [];
      const fakeBody = {
        appendChild: (node: { parentNode?: unknown }) => {
          node.parentNode = fakeBody;
        },
        removeChild: (node: { parentNode?: unknown }) => {
          removedFromParent.push(node);
          node.parentNode = null;
        },
      };
      const fakeArea = {
        value: '',
        parentNode: null as typeof fakeBody | null,
        style: {} as Record<string, string>,
        setAttribute: vi.fn(),
        focus: vi.fn(),
        select: vi.fn(),
      };
      const execCommand = vi.fn().mockImplementationOnce(() => true).mockImplementationOnce(() => {
        throw new Error('execCommand blocked');
      });
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          activeElement: previousActive,
          createElement: () => fakeArea,
          body: fakeBody,
          execCommand,
        },
      });

      expect(await copyHandoffText('Memo 1')).toBe(true);
      expect(removedFromParent).toEqual([fakeArea]);
      expect(fakeArea.parentNode).toBeNull();
      expect(prevFocusFn).toHaveBeenCalledTimes(1);

      expect(await copyHandoffText('Memo 2')).toBe(false);
      expect(removedFromParent).toEqual([fakeArea, fakeArea]);
      expect(fakeArea.parentNode).toBeNull();
      expect(prevFocusFn).toHaveBeenCalledTimes(2);
    } finally {
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
      else Reflect.deleteProperty(globalThis, 'navigator');
      if (origDoc) Object.defineProperty(globalThis, 'document', origDoc);
      else Reflect.deleteProperty(globalThis, 'document');
    }
  });
});

describe('Operational Handoffs & Decision-Conflict Triage Workbench mounted DOM flows (#9859)', () => {
  const domHarness = createScopedDomHarness(() => {
    rpcState.client.clear();
    rpcState.modules = ['kernel', 'meetings', 'finance', 'projects', 'notes'];
    rpcState.dealPropose.mockReset();
    rpcState.dealConfirm.mockReset();
    rpcState.conflictCheck.mockReset();
    rpcState.payPromiseVy.mockReset();
    rpcState.payReminderSet.mockReset();
    rpcState.portalSaveDraft.mockReset();
    rpcState.procedurePropose.mockReset();
    rpcState.procedureSave.mockReset();
  });

  const mountedRoots: Root[] = [];
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
    domHarness.installScopedDom();
  });

  afterEach(async () => {
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
    while (mountedRoots.length > 0) {
      const root = mountedRoots.pop()!;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
  });

  function stubClipboard(writeText: (text: string) => Promise<void>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

  function mount(initialNode: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    mountedRoots.push(root);
    const render = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={rpcState.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {node}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });
    };
    return { container, render };
  }

  it('Deal Update: live counters, 1-click copy, Clear draft, 44px targets, and meetingId switch isolation with stale-async guard', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    stubClipboard(writeText);

    const status1: DealUpdateStatus = {
      meetingId: M1,
      available: true,
      enabled: true,
      reason: null,
      deal: { id: DEAL_1, title: 'Cơ hội A', stage: 'Báo giá' },
      minutesKey: 'k1',
      orgVisible: false,
    };
    const status2: DealUpdateStatus = {
      meetingId: M2,
      available: true,
      enabled: true,
      reason: null,
      deal: { id: DEAL_2, title: 'Cơ hội B', stage: 'Đàm phán' },
      minutesKey: 'k2',
      orgVisible: true,
    };
    rpcState.client.setQueryData(['meetings', 'dealUpdate', 'status', { meetingId: M1 }], status1);
    rpcState.client.setQueryData(['meetings', 'dealUpdate', 'status', { meetingId: M2 }], status2);

    const pendingPropose = createDeferred<DealUpdateAnswer>();

    const { container, render } = mount(<MeetingDealUpdate meetingId={M1} />, 'vi');
    await render();

    const askBtn = container.querySelector('[data-testid="deal-update-ask"]');
    const saveBtn = container.querySelector('[data-testid="deal-update-save"]');
    const stepInput = container.querySelector('[data-testid="deal-update-step"]');
    const noteInput = container.querySelector('[data-testid="deal-update-note"]');
    const copyBtn = container.querySelector('[data-testid="deal-update-copy"]');

    expect(askBtn?.className).toContain('max-md:min-h-11');
    expect(saveBtn?.className).toContain('max-md:min-h-11');
    expect(stepInput?.className).toContain('max-md:min-h-11');
    expect(copyBtn?.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="deal-update-clear"]')).toBeNull();

    // Type near-limit step text and check counter + warning class.
    const nearStep = 'A'.repeat(Math.ceil(DEAL_UPDATE_STEP_MAX * 0.85));
    await act(async () => {
      setInputValue(stepInput, nearStep);
      setInputValue(noteInput, 'Chốt tiến độ giao hàng.');
    });
    expect(container.querySelector('[data-testid="deal-update-step-count"]')?.textContent).toBe(
      `${nearStep.length}/${DEAL_UPDATE_STEP_MAX}`,
    );
    expect(container.querySelector('[data-testid="deal-update-step-count"]')?.className).toContain('text-warning');
    expect(container.querySelector('[data-testid="deal-update-note-count"]')?.textContent).toBe(
      `23/${DEAL_UPDATE_NOTE_MAX}`,
    );
    // orgVisible=false still gates Save until audience checkbox is ticked.
    expect(saveBtn?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="deal-update-clear"]')).not.toBeNull();

    // 1-click copy writes plain text and updates polite status.
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copied).toContain('Cơ hội A');
    expect(copied).toContain('Chốt tiến độ giao hàng.');
    expect(container.querySelector('[data-testid="deal-update-copy-status"]')?.textContent).toBe(
      viMessages.meetings.dealUpdate.copied,
    );

    // Clear draft resets fields and hides clear button.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="deal-update-clear"]'));
    });
    expect((container.querySelector('[data-testid="deal-update-step"]') as FakeDomNode).value).toBe('');
    expect(container.querySelector('[data-testid="deal-update-clear"]')).toBeNull();

    // Start propose on M1, click Clear draft while it is still in flight, and verify late answer does not refill M1.
    const clearedPropose = createDeferred<DealUpdateAnswer>();
    rpcState.dealPropose.mockReturnValueOnce(clearedPropose.promise);
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="deal-update-step"]'), 'Nháp sắp xóa');
      clickNode(container.querySelector('[data-testid="deal-update-ask"]'));
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="deal-update-clear"]'));
    });
    await act(async () => {
      clearedPropose.resolve({
        ai: 'used',
        dealId: DEAL_1,
        minutesKey: 'k1',
        nextStep: { text: 'Đề xuất trễ sau khi xóa', dueOn: '2026-12-29', dueItemTitle: null },
        note: 'Ghi chú trễ',
        dropped: 0,
        errorCode: null,
      });
      await flushMicrotasks();
    });
    expect((container.querySelector('[data-testid="deal-update-step"]') as FakeDomNode).value).toBe('');
    expect(container.querySelector('[data-testid="deal-update-read"]')).toBeNull();

    // Start propose on M1, switch to M2 before it resolves, then resolve M1: M2 must remain clean.
    rpcState.dealPropose.mockReturnValueOnce(pendingPropose.promise);
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="deal-update-step"]'), 'Việc của M1');
      clickNode(container.querySelector('[data-testid="deal-update-ask"]'));
    });
    await render(<MeetingDealUpdate meetingId={M2} />);
    await act(async () => {
      pendingPropose.resolve({
        ai: 'used',
        dealId: DEAL_1,
        minutesKey: 'k1',
        nextStep: { text: 'Rò rỉ từ M1', dueOn: '2026-12-30', dueItemTitle: null },
        note: 'Ghi chú rò rỉ',
        dropped: 0,
        errorCode: null,
      });
      await flushMicrotasks();
    });

    expect(container.textContent).toContain('Cơ hội B');
    expect((container.querySelector('[data-testid="deal-update-step"]') as FakeDomNode).value).toBe('');
    expect((container.querySelector('[data-testid="deal-update-note"]') as FakeDomNode).value).toBe('');
    expect(container.querySelector('[data-testid="deal-update-read"]')).toBeNull();

    // Under StrictMode, a live propose on M2 still populates the card cleanly.
    rpcState.dealPropose.mockResolvedValueOnce({
      ai: 'used',
      dealId: DEAL_2,
      minutesKey: 'k2',
      nextStep: { text: 'Gửi hợp đồng M2', dueOn: '2026-12-31', dueItemTitle: 'Hợp đồng B' },
      note: 'Chốt tiến độ M2',
      dropped: 0,
      errorCode: null,
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="deal-update-ask"]'));
      await flushMicrotasks();
    });
    expect((container.querySelector('[data-testid="deal-update-step"]') as FakeDomNode).value).toBe('Gửi hợp đồng M2');
    expect(container.querySelector('[data-testid="deal-update-read"]')).not.toBeNull();
  });

  it('Decision Conflict: per-conflict checklist, progress pill, unreviewed filter, copy, and meetingId switch isolation', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    stubClipboard(writeText);

    rpcState.client.setQueryData(['meetings', 'decisionConflict', 'status', { meetingId: M1 }], {
      meetingId: M1,
      enabled: true,
      reason: null,
    });
    rpcState.client.setQueryData(['meetings', 'decisionConflict', 'status', { meetingId: M2 }], {
      meetingId: M2,
      enabled: true,
      reason: null,
    });

    const answerM1: DecisionConflictAnswer = {
      state: 'listed',
      errorCode: null,
      dropped: 0,
      conflicts: [
        { draft: 'Giá sỉ từ 100 cái.', earlier: 'Giá sỉ từ 50 cái.', earlierMeetingId: M1, earlierHeldOn: '2026-11-20', why: 'Đổi ngưỡng sỉ.' },
        { draft: 'Giao trong 7 ngày.', earlier: 'Giao trong 3 ngày.', earlierMeetingId: M2, earlierHeldOn: '2026-11-25', why: 'Đổi thời gian giao.' },
      ],
    };
    const pendingSecondRun = createDeferred<DecisionConflictAnswer>();
    rpcState.conflictCheck.mockResolvedValueOnce(answerM1).mockReturnValueOnce(pendingSecondRun.promise);

    const { container, render } = mount(<MeetingDecisionConflict meetingId={M1} isRecorder slug="acme" />, 'en');
    await render();

    const runBtn = container.querySelector('[data-testid="decision-conflict-run"]');
    expect(runBtn?.className).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(runBtn);
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="decision-conflict-progress"]')?.textContent).toBe('0/2 reviewed');
    expect(container.querySelector('[data-testid="decision-conflict-filter-all"]')?.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="decision-conflict-filter-unreviewed"]')?.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="decision-conflict-dismiss"]')?.className).toContain('max-md:min-h-11');
    expect(container.querySelectorAll('[data-testid="decision-conflict-line"]')).toHaveLength(2);

    // Mark first conflict reviewed and filter to unreviewed only.
    await act(async () => {
      setCheckboxInLabel(container.querySelector('[data-testid="decision-conflict-check-label-0"]'), true);
    });
    expect(container.querySelector('[data-testid="decision-conflict-progress"]')?.textContent).toBe('1/2 reviewed');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="decision-conflict-filter-unreviewed"]'));
    });
    expect(container.querySelectorAll('[data-testid="decision-conflict-line"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="decision-conflict-line"]')?.textContent).toContain('Giao trong 7 ngày.');

    // Mark remaining conflict reviewed -> shows all-reviewed note.
    await act(async () => {
      setCheckboxInLabel(container.querySelector('[data-testid="decision-conflict-check-label-1"]'), true);
    });
    expect(container.querySelector('[data-testid="decision-conflict-progress"]')?.textContent).toBe('2/2 reviewed');
    expect(container.querySelector('[data-testid="decision-conflict-all-reviewed"]')?.textContent).toBe(
      en.meetings.decisionConflict.allReviewed,
    );

    // 1-click copy copies conflict summary and reports status.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="decision-conflict-copy"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect((writeText.mock.calls[0] as unknown as [string])[0]).toContain('Giá sỉ từ 100 cái.');
    expect(container.querySelector('[data-testid="decision-conflict-copy-status"]')?.textContent).toBe(
      en.meetings.decisionConflict.copied,
    );

    // Start another check on M1, switch to M2 before it resolves, then resolve: M2 stays clean.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="decision-conflict-run"]'));
    });
    await render(<MeetingDecisionConflict meetingId={M2} isRecorder slug="acme" />);
    await act(async () => {
      pendingSecondRun.resolve(answerM1);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="decision-conflict-answer"]')).toBeNull();
  });

  it('Payment Promise: option pause tags, pause-effect preview, 44px select, copy memo, explicit apply, and meetingId switch reset', async () => {
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('denied'));
    stubClipboard(writeText);

    const checkM1: PayPromiseCheckOutput = {
      meetingId: M1,
      parties: [
        { partyId: PARTY_1, name: 'Công ty Hoa Mai', pausedUntil: null },
        { partyId: PARTY_2, name: 'Công ty Nam Phương', pausedUntil: '2026-12-15' },
        { partyId: PARTY_3, name: 'Công ty Minh Châu', pausedUntil: '2026-12-28' },
      ],
      proposal: {
        promisedOn: '2026-12-20',
        citedLine: 'Khách hẹn thanh toán vào ngày 20/12/2026',
        sourceKind: 'decision',
        sourceIndex: 0,
        itemId: null,
      },
    };
    const checkM2: PayPromiseCheckOutput = {
      meetingId: M2,
      parties: [{ partyId: PARTY_1, name: 'Công ty Hoa Mai', pausedUntil: null }],
      proposal: null,
    };
    rpcState.client.setQueryData(['meetings', 'payPromise', 'check', { meetingId: M1 }], checkM1);
    rpcState.client.setQueryData(['meetings', 'payPromise', 'check', { meetingId: M2 }], checkM2);
    rpcState.client.setQueryData(['meetings', 'payPromise', 'status', { meetingId: M2 }], {
      meetingId: M2,
      enabled: true,
      reason: null,
    });
    rpcState.client.setQueryData(['ai', 'meter', { module: 'meetings' }], {
      aiOn: true,
      state: 'ok',
      resetAt: '2027-01-01T00:00:00.000Z',
      percent: 10,
    });
    rpcState.payReminderSet.mockResolvedValue({ pausedUntil: '2026-12-20' });

    const { container, render } = mount(<MeetingPayPromise meetingId={M1} />, 'vi');
    await render();

    const select = container.querySelector('[data-testid="meeting-pay-promise-party"]');
    expect(select?.className).toContain('max-md:min-h-11');
    const optionTexts = select?.querySelectorAll('option').map((o) => o.textContent) ?? [];
    expect(optionTexts.some((t) => t.includes('Công ty Nam Phương') && t.includes('15/12/2026'))).toBe(true);
    expect(optionTexts.some((t) => t.includes('Công ty Minh Châu') && t.includes('28/12/2026'))).toBe(true);

    // Before picking a customer: preview explains no change to invoice amounts/due dates.
    expect(container.querySelector('[data-testid="meeting-pay-promise-preview"]')?.getAttribute('data-pause-effect')).toBe(
      'no_customer',
    );

    // Pick customer with shorter existing pause -> extends_pause preview.
    await act(async () => {
      setSelectValue(select, PARTY_2);
    });
    expect(container.querySelector('[data-testid="meeting-pay-promise-preview"]')?.getAttribute('data-pause-effect')).toBe(
      'extends_pause',
    );
    expect(container.querySelector('[data-testid="meeting-pay-promise-preview"]')?.textContent).toContain('15/12/2026');
    expect(container.querySelector('[data-testid="meeting-pay-promise-preview"]')?.textContent).toContain('20/12/2026');

    // Copy memo succeeds then fails politely on second call.
    const copyBtn = container.querySelector('[data-testid="meeting-pay-promise-copy"]');
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const memo = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(memo).toContain('Công ty Nam Phương');
    expect(memo).toContain('20/12/2026');
    expect(container.querySelector('[data-testid="meeting-pay-promise-copy-status"]')?.textContent).toBe(
      viMessages.meetings.payPromise.copied,
    );

    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-pay-promise-copy-status"]')?.textContent).toBe(
      viMessages.meetings.payPromise.copyFailed,
    );

    // Explicit click applies pause with keepLongerPausedUntil: true.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-pay-promise-apply"]'));
      await flushMicrotasks();
    });
    expect(rpcState.payReminderSet).toHaveBeenCalledWith({
      partyId: PARTY_2,
      pausedUntil: '2026-12-20',
      keepLongerPausedUntil: true,
    });
    expect(container.querySelector('[data-testid="meeting-pay-promise-saved"]')).not.toBeNull();

    // Switch to M2 -> savedNotice and card state do not leak; Vy trigger card shows cleanly.
    await render(<MeetingPayPromise meetingId={M2} />);
    expect(container.querySelector('[data-testid="meeting-pay-promise-saved"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-pay-promise-vy-card"]')).not.toBeNull();
  });

  it('Portal Update: live counters, line/word stats, manual reset with AI off, aria-describedby on blank save, and copy draft', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    stubClipboard(writeText);

    const source: MeetingPortalUpdateSource = {
      meetingId: M1,
      hasPublishedMinutes: true,
      projects: [{ projectId: PROJECT_1, projectName: 'Website Acme', links: [{ portalLinkId: LINK_1, label: 'Acme Portal' }] }],
      defaultDraft: {
        title: 'Cập nhật tuần 1',
        bodyMd: 'Hoàn tất thiết kế.\nChuyển sang kiểm thử.',
      },
      ai: { enabled: false, reason: 'off', estimate: null },
      minutes: {
        title: 'Nghiệm thu tuần 1',
        date: '2026-12-18',
        language: 'vi',
        summary: 'Tóm tắt.',
        decisions: [],
        items: [],
      },
    };
    rpcState.client.setQueryData(['meetings', 'portalUpdate', 'source', { meetingId: M1 }], source);
    rpcState.client.setQueryData(['ai', 'meter', { module: 'meetings' }], {
      aiOn: false,
      state: 'off',
      resetAt: '2027-01-01T00:00:00.000Z',
      percent: 0,
    });

    const { container, render } = mount(<MeetingPortalUpdate meetingId={M1} slug="acme" />, 'vi');
    await render();

    expect(container.querySelector('[data-testid="portal-update-vy-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="portal-update-reset-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="portal-update-title-count"]')?.textContent).toBe(
      `15/${MEETING_PORTAL_UPDATE_TITLE_MAX}`,
    );
    expect(container.querySelector('[data-testid="portal-update-body-count"]')?.textContent).toBe(
      `${source.defaultDraft!.bodyMd.length}/${MEETING_PORTAL_UPDATE_BODY_MAX}`,
    );
    expect(container.querySelector('[data-testid="portal-update-body-stats"]')?.textContent).toContain('2 dòng');

    // Manual edit with AI off exposes reset button; blanking title disables Save with aria-describedby.
    const titleInput = container.querySelector('[data-testid="portal-update-title-input"]');
    await act(async () => {
      setInputValue(titleInput, '');
    });
    const saveBtn = container.querySelector('[data-testid="portal-update-save-btn"]');
    const saveWhy = container.querySelector('[data-testid="portal-update-save-why"]');
    expect(saveBtn?.disabled).toBe(true);
    expect(saveWhy).not.toBeNull();
    expect(saveBtn?.getAttribute('aria-describedby')).toBe(saveWhy?.getAttribute('id'));
    expect(container.querySelector('[data-testid="portal-update-reset-btn"]')).not.toBeNull();

    // Reset reverts manual edits back to defaultDraft and hides reset button.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="portal-update-reset-btn"]'));
    });
    expect((container.querySelector('[data-testid="portal-update-title-input"]') as FakeDomNode).value).toBe('Cập nhật tuần 1');
    expect(container.querySelector('[data-testid="portal-update-reset-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="portal-update-save-why"]')).toBeNull();

    // 1-click copy copies title + bodyMd plain text.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="portal-update-copy-btn"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledWith('Cập nhật tuần 1\n\nHoàn tất thiết kế.\nChuyển sang kiểm thử.');
    expect(container.querySelector('[data-testid="portal-update-copy-status"]')?.textContent).toBe(
      viMessages.meetings.portalUpdate.copied,
    );

    // Under StrictMode, explicit Save draft still calls updateSaveDraft and renders saved feedback.
    rpcState.portalSaveDraft.mockResolvedValueOnce({ update: { id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a99' } });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="portal-update-save-btn"]'));
      await flushMicrotasks();
    });
    expect(rpcState.portalSaveDraft).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="portal-update-saved"]')).not.toBeNull();
  });

  it('Procedure: summary strip, speaker filter preserving step numbers, copy with timestamps, 44px targets, and meetingId reset', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    stubClipboard(writeText);

    rpcState.client.setQueryData(['meetings', 'procedure', 'status', { meetingId: M1 }], {
      meetingId: M1,
      enabled: true,
      reason: null,
    });
    rpcState.client.setQueryData(['meetings', 'procedure', 'status', { meetingId: M2 }], {
      meetingId: M2,
      enabled: true,
      reason: null,
    });

    const procAnswer: ProcedureAnswer = {
      runId: RUN_1,
      reason: null,
      errorCode: null,
      dropped: 0,
      proposal: {
        title: 'Quy trình xử lý đơn hàng',
        steps: [
          { text: 'Tiếp nhận đơn.', who: 'Lan', cites: [10] },
          { text: 'Kiểm tra tồn kho.', who: 'Nam', cites: [75] },
          { text: 'Xác nhận giao hàng.', who: 'Lan', cites: [185] },
        ],
      },
    };
    rpcState.procedurePropose.mockResolvedValueOnce(procAnswer);
    rpcState.procedureSave.mockResolvedValueOnce({ meetingId: M1, noteId: NOTE_1, revision: 1 });

    const { container, render } = mount(
      <MeetingProcedure slug="acme" meetingId={M1} isRecorder hasTranscript onJump={() => undefined} />,
      'vi',
    );
    await render();

    const runBtn = container.querySelector('[data-testid="procedure-run"]');
    expect(runBtn?.className).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(runBtn);
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="procedure-summary"]')?.textContent).toContain('3 bước');
    expect(container.querySelector('[data-testid="procedure-summary"]')?.textContent).toContain('2 người thực hiện');
    expect(container.querySelector('[data-testid="procedure-save"]')?.className).toContain('max-md:min-h-11');

    // Filter to Nam -> preserves original step number 2!
    const namChip = container.querySelector('[data-procedure-speaker="Nam"]');
    expect(namChip?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(namChip);
    });
    const visibleSteps = container.querySelectorAll('[data-testid="procedure-step"]');
    expect(visibleSteps).toHaveLength(1);
    expect(visibleSteps[0]?.getAttribute('data-step-number')).toBe('2');
    expect(visibleSteps[0]?.textContent).toContain('Kiểm tra tồn kho.');

    // Copy filtered procedure includes original step number + speaker + [1:15].
    await act(async () => {
      clickNode(container.querySelector('[data-procedure-copy="true"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledWith('Quy trình xử lý đơn hàng\n\n2. Kiểm tra tồn kho. (Người làm: Nam | [1:15])');
    expect(container.querySelector('[data-testid="procedure-copy-status"]')?.textContent).toBe(
      viMessages.meetings.procedure.copied,
    );

    // Explicit two-step save sends only { meetingId, runId }.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="procedure-save"]'));
      await flushMicrotasks();
    });
    expect(rpcState.procedureSave).toHaveBeenCalledWith({ meetingId: M1, runId: RUN_1 });

    // Switching meetingId resets standalone MeetingProcedure with zero proposal leakage.
    await render(<MeetingProcedure slug="acme" meetingId={M2} isRecorder hasTranscript onJump={() => undefined} />);
    expect(container.querySelector('[data-testid="procedure-proposal"]')).toBeNull();
  });

  it('DecisionConflictResult and ProcedureResult stay clean when rendered standalone', async () => {
    const conflictView = mount(
      <DecisionConflictResult
        answer={{
          state: 'listed',
          errorCode: null,
          dropped: 0,
          conflicts: [{ draft: 'D1', earlier: 'E1', earlierMeetingId: M1, earlierHeldOn: '2026-12-01', why: 'W1' }],
        }}
        slug="acme"
        onDismiss={() => undefined}
      />,
      'en',
    );
    await conflictView.render();
    // Single conflict hides the filter chips (only shown for >= 2 conflicts).
    expect(conflictView.container.querySelector('[data-testid="decision-conflict-filters"]')).toBeNull();
    expect(conflictView.container.querySelector('[data-testid="decision-conflict-progress"]')?.textContent).toBe('0/1 reviewed');

    const procView = mount(
      <ProcedureResult
        answer={{
          runId: RUN_1,
          reason: null,
          errorCode: null,
          dropped: 0,
          proposal: { title: 'Simple SOP', steps: [{ text: 'Step 1', who: 'Lan', cites: [5] }] },
        }}
        slug="acme"
        onJump={() => undefined}
        onSave={() => undefined}
        saving={false}
        saved={null}
        saveError={null}
      />,
      'en',
    );
    await procView.render();
    // Single speaker hides speaker filter chips (only shown for >= 2 distinct speakers).
    expect(procView.container.querySelector('[data-testid="procedure-speaker-filters"]')).toBeNull();
    expect(procView.container.querySelector('[data-testid="procedure-summary"]')?.textContent).toContain('1 step');
  });
});

describe('VI/EN i18n parity and brand safety for Handoffs Workbench (#9859)', () => {
  function flattenStrings(node: unknown, prefix = ''): Array<[string, string]> {
    if (typeof node === 'string') return [[prefix, node]];
    return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
      flattenStrings(value, prefix ? `${prefix}.${key}` : key),
    );
  }

  function placeholdersOf(text: string): string[] {
    return [...new Set([...text.matchAll(/\{\s*([A-Za-z_]\w*)\s*[,}]/g)].map((m) => m[1]!))].sort();
  }

  it('maintains 100% VI/EN parity and brand/ratchet safety across all 5 meetings sub-objects', () => {
    const groups = ['dealUpdate', 'portalUpdate', 'payPromise', 'decisionConflict', 'procedure'] as const;
    for (const group of groups) {
      const viEntries = flattenStrings(viMessages.meetings[group]);
      const enEntries = flattenStrings(en.meetings[group]);
      expect(viEntries.map(([k]) => k).sort(), group).toEqual(enEntries.map(([k]) => k).sort());

      const enMap = new Map(enEntries);
      for (const [key, viText] of viEntries) {
        const enText = enMap.get(key)!;
        expect(placeholdersOf(viText), `${group}.${key}`).toEqual(placeholdersOf(enText));
        const forbiddenBrandRe = new RegExp(`\\b(${['Cr', 'ove'].join('')}|${['assist', 'ant'].join('')})\\b`, 'i');
        const forbiddenViRe = new RegExp(['trợ ', 'lý'].join(''), 'i');
        for (const text of [viText, enText]) {
          expect(text, `${group}.${key}`).not.toContain('\u2014');
          expect(text, `${group}.${key}`).not.toMatch(forbiddenBrandRe);
          expect(text.normalize('NFC'), `${group}.${key}`).not.toMatch(forbiddenViRe);
          expect(text, `${group}.${key}`).not.toMatch(/\{(gm|finance|sales|marketing|system)\}/);
        }
      }
    }

    const addedKeys: Record<(typeof groups)[number], readonly string[]> = {
      dealUpdate: ['charCount', 'copy', 'copied', 'copyFailed', 'clearDraft', 'copyDeal', 'copyDue'],
      portalUpdate: ['charCount', 'bodyStats', 'copyBtn', 'copied', 'copyFailed', 'needTitleAndBody'],
      payPromise: [
        'optionAlreadyPaused',
        'optionPausedUntil',
        'previewNew',
        'previewExtend',
        'previewCovered',
        'previewPickCustomer',
        'copy',
        'copied',
        'copyFailed',
        'copyCustomer',
        'copyPromisedDate',
      ],
      decisionConflict: [
        'reviewedProgress',
        'filterLabel',
        'filterAll',
        'filterUnreviewed',
        'markReviewed',
        'allReviewed',
        'copy',
        'copied',
        'copyFailed',
        'copyReason',
      ],
      procedure: [
        'summaryWithSpeakers',
        'summaryStepsOnly',
        'filterSpeakerLabel',
        'filterAll',
        'filterSpeaker',
        'copy',
        'copied',
        'copyFailed',
      ],
    };

    for (const group of groups) {
      const viObj = viMessages.meetings[group] as unknown as Record<string, string>;
      const enObj = en.meetings[group] as unknown as Record<string, string>;
      for (const key of addedKeys[group]) {
        const viVal = viObj[key]!;
        const enVal = enObj[key]!;
        expect(viVal.length, `vi ${group}.${key}`).toBeGreaterThan(0);
        expect(viVal.length, `vi ${group}.${key}`).toBeLessThanOrEqual(140);
        expect(enVal.length, `en ${group}.${key}`).toBeGreaterThan(0);
        for (const val of [viVal, enVal]) {
          expect(val, `${group}.${key}`).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty|Hy)\b/);
          expect(val, `${group}.${key}`).not.toContain('\u2013');
        }
      }
    }
  });
});
