// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, cross-meeting isolation, and accessibility tests for Issue #9880:
// notes authoring, notes-to-minutes, transcript import, docx export, and open focus workbench.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MINUTES_DOCX_MIME,
  NOTES_BODY_MAX,
  type MinutesDocx,
  type NotesMinutesAnswer,
  type NotesMinutesStatus,
  type NotesPreview,
  type OpenFocusAnswer,
  type OpenFocusPick,
  type Summarized,
  type TranscriptExtractReady,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildTranscriptFileSummary,
  canonicalOpenFocusAskKey,
  copyWorkbenchText,
  countNotesPreviewLines,
  countOpenFocusPicks,
  extractTranscriptPreviewLines,
  filterNotesPreviewSections,
  filterOpenFocusPicks,
  formatFileSizeLabel,
  formatNotesMinutesPlainText,
  formatNotesPlainText,
  formatNotesPreviewPlainText,
  formatOpenFocusChecklistPlainText,
  getNotesCharBudget,
  sanitizeWorkbenchInline,
  sanitizeWorkbenchMultiline,
  stripUnsafeChars,
  summarizeNotesMinutesDraft,
  type NotesPreviewFilter,
  type OpenFocusFilter,
} from '../src/lib/meeting-notes-focus-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000009881';
const MEETING_2 = '00000000-0000-4000-8000-000000009882';
const RUN_1 = '11111111-1111-4111-8111-111111111111';
const RUN_2 = '11111111-1111-4111-8111-111111111112';
const PICK_1 = '22222222-2222-4222-8222-222222222221';
const PICK_2 = '22222222-2222-4222-8222-222222222222';
const PICK_3 = '22222222-2222-4222-8222-222222222223';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mocks = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  copiedTexts: [] as string[],
  copyShouldSucceed: true,
  notesSaveCalls: [] as Array<{ meetingId: string; body: string; basedOn: string | null }>,
  notesSaveHandler: null as ((input: { meetingId: string; body: string; basedOn: string | null }) => Promise<{ meetingId: string; saved: boolean; updatedAt: string | null }>) | null,
  enhanceCalls: [] as Array<{ meetingId: string }>,
  enhanceHandler: null as ((input: { meetingId: string }) => Promise<Summarized>) | null,
  copySummaryCalls: [] as Array<{ meetingId: string; runId: string }>,
  copySummaryHandler: null as ((input: { meetingId: string; runId: string }) => Promise<{ meetingId: string; decisions: number; items: number; dropped: number }>) | null,
  notesMinutesWriteCalls: [] as Array<{ meetingId: string }>,
  notesMinutesWriteHandler: null as ((input: { meetingId: string }) => Promise<NotesMinutesAnswer>) | null,
  notesMinutesApplyCalls: [] as Array<Record<string, unknown>>,
  notesMinutesApplyHandler: null as ((input: Record<string, unknown>) => Promise<unknown>) | null,
  openFocusPickCalls: [] as Array<Record<string, unknown>>,
  openFocusPickHandler: null as ((input: Record<string, unknown>) => Promise<OpenFocusAnswer>) | null,
  docxDownloadCalls: [] as Array<Record<string, unknown>>,
  docxDownloadHandler: null as ((input: Record<string, unknown>) => Promise<MinutesDocx>) | null,
  attachCalls: [] as Array<{ meetingId: string; format: string; text: string }>,
  extractFn: vi.fn<(file: File, options?: { signal?: AbortSignal }) => Promise<TranscriptExtractReady>>(),
}));

vi.mock('../src/lib/project-calendar-ics.ts', () => ({
  copyTextWithFallback: async (text: string) => {
    mocks.copiedTexts.push(text);
    return mocks.copyShouldSucceed;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  mocks.client = qc;
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: () => new Promise(() => undefined),
          });
        }
        if (prop === 'queryKey') {
          return (opts?: { input?: Record<string, unknown> }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input?: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.results.notesSave') {
              const payload = input as { meetingId: string; body: string; basedOn: string | null };
              mocks.notesSaveCalls.push(payload);
              if (mocks.notesSaveHandler) return mocks.notesSaveHandler(payload);
              return { meetingId: payload.meetingId, saved: payload.body !== '', updatedAt: '2026-12-18T10:00:00.000Z' };
            }
            if (route === 'meetings.results.enhance') {
              const payload = input as { meetingId: string };
              mocks.enhanceCalls.push(payload);
              if (mocks.enhanceHandler) return mocks.enhanceHandler(payload);
              return { meetingId: payload.meetingId, runId: RUN_1, state: 'ready', errorCode: null };
            }
            if (route === 'meetings.results.copySummary') {
              const payload = input as { meetingId: string; runId: string };
              mocks.copySummaryCalls.push(payload);
              if (mocks.copySummaryHandler) return mocks.copySummaryHandler(payload);
              return { meetingId: payload.meetingId, decisions: 1, items: 1, dropped: 0 };
            }
            if (route === 'meetings.notesMinutes.write') {
              const payload = input as { meetingId: string };
              mocks.notesMinutesWriteCalls.push(payload);
              if (mocks.notesMinutesWriteHandler) return mocks.notesMinutesWriteHandler(payload);
              return { state: 'none', runId: null, errorCode: null, summary: '', decisions: [], items: [], dropped: 0 };
            }
            if (route === 'meetings.notesMinutes.apply') {
              const payload = (input ?? {}) as Record<string, unknown>;
              mocks.notesMinutesApplyCalls.push(payload);
              if (mocks.notesMinutesApplyHandler) return mocks.notesMinutesApplyHandler(payload);
              return { meetingId: String(payload.meetingId ?? ''), decisions: 1, items: 1, replaced: false, alreadyApplied: false };
            }
            if (route === 'meetings.openFocus.pick') {
              const payload = (input ?? {}) as Record<string, unknown>;
              mocks.openFocusPickCalls.push(payload);
              if (mocks.openFocusPickHandler) return mocks.openFocusPickHandler(payload);
              return { by: 'rules', why: 'off', picks: [], rows: 0, offered: 0, more: false, dropped: 0 };
            }
            if (route === 'meetings.minutesDocx.download') {
              const payload = (input ?? {}) as Record<string, unknown>;
              mocks.docxDownloadCalls.push(payload);
              if (mocks.docxDownloadHandler) return mocks.docxDownloadHandler(payload);
              return {
                filename: 'Bien-ban.docx',
                mimeType: MINUTES_DOCX_MIME,
                bytes: 4,
                contentBase64: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString('base64'),
              };
            }
            if (route === 'meetings.transcript.attachFile') {
              const payload = input as { meetingId: string; format: string; text: string };
              mocks.attachCalls.push(payload);
              return { meetingId: payload.meetingId, segmentCount: 2 };
            }
            return {};
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    extractMeetingTranscriptDocx: (file: File, options?: { signal?: AbortSignal }) => mocks.extractFn(file, options),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `date:${v.slice(0, 10)}`,
    aiAmount: (v: string) => `$${v}`,
    number: (v: number | bigint | string) => String(v),
    money: (v: string) => `vnd:${v}`,
  }),
  useLocaleSetting: () => ({ locale: 'vi' as const, setLocale: () => undefined }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingNotes, NotesPreviewPanel } = await import('../src/components/meeting-notes.tsx');
const { MeetingNotesMinutes, NotesMinutesBody } = await import('../src/components/meeting-notes-minutes.tsx');
const { MeetingOpenFocus, OpenFocusResult } = await import('../src/components/meeting-open-focus.tsx');
const { MinutesDocxButton } = await import('../src/components/meeting-minutes-docx.tsx');
const { TranscriptAttach } = await import('../src/components/meeting-transcript-attach.tsx');

const domHarness = createScopedDomHarness();

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setFieldValue(node: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

// React 19 initTextarea writes initial controlled <textarea> text to defaultValue on FakeDomNode
// and writes subsequent updates to value; read both so mount and post-edit assertions agree.
function readTextareaValue(node: FakeDomNode | null | undefined): string {
  if (!node) return '';
  return node.value || ((node as unknown as { defaultValue?: string }).defaultValue ?? '') || node.textContent;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

async function mountNode(node: ReactNode, locale: 'en' | 'vi' = 'en') {
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  const render = async (next: ReactNode) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={mocks.client}>
          <IntlProvider locale={locale} messages={catalog(locale)}>
            {next}
          </IntlProvider>
        </QueryClientProvider>,
      );
      await flushMicrotasks();
    });
  };
  await render(node);
  return { container, render };
}

function makePick(id: string, over: Partial<OpenFocusPick> = {}): OpenFocusPick {
  return {
    id,
    meetingId: MEETING_1,
    meetingTitle: 'Weekly Ops',
    heldAt: '2026-12-10T02:00:00.000Z',
    title: 'Send proposal',
    whenDate: '2026-12-12',
    overdue: false,
    assigned: true,
    reason: null,
    ...over,
  };
}

describe('meeting-notes-focus-workbench pure helpers', () => {
  it('computes code-point char budget accurately with astral emoji and >=85% warning threshold', () => {
    const low = getNotesCharBudget('Xin chào', 100);
    expect(low).toEqual({
      used: 8,
      max: 100,
      remaining: 92,
      percent: 8,
      nearLimit: false,
      atLimit: false,
      tone: 'normal',
    });

    const warn = getNotesCharBudget('😀'.repeat(5100), NOTES_BODY_MAX);
    expect(warn.used).toBe(5100);
    expect(warn.nearLimit).toBe(true);
    expect(warn.atLimit).toBe(false);
    expect(warn.tone).toBe('warning');

    const limit = getNotesCharBudget('😀'.repeat(NOTES_BODY_MAX), NOTES_BODY_MAX);
    expect(limit.used).toBe(NOTES_BODY_MAX);
    expect(limit.remaining).toBe(0);
    expect(limit.atLimit).toBe(true);
    expect(limit.tone).toBe('limit');
  });

  it('counts, filters, and formats notes and preview plain text safely without control/bidi chars', () => {
    const raw = 'Dòng 1\u202e\u0007\r\nDòng 2\tOK  ';
    expect(formatNotesPlainText(raw)).toBe('Dòng 1\nDòng 2 OK');

    const sections: NotesPreview['enhanced']['sections'] = [
      {
        key: 'progress',
        lines: [
          { own: true, text: 'Chốt giá\u200f gói A', seconds: null },
          { own: false, text: 'Khách hẹn thứ Sáu', seconds: 125 },
        ],
      },
      {
        key: 'plan',
        lines: [{ own: true, text: 'Gửi hợp đồng', seconds: null }],
      },
    ];
    expect(countNotesPreviewLines(sections)).toEqual({ all: 3, own: 2, added: 1 });
    expect(filterNotesPreviewSections(sections, 'added')).toEqual([
      { key: 'progress', lines: [{ own: false, text: 'Khách hẹn thứ Sáu', seconds: 125 }] },
    ]);
    const formatted = formatNotesPreviewPlainText(sections, {
      filter: 'all',
      sectionHeadingOf: (key) => (key === 'progress' ? 'Progress' : 'Plan'),
      addedTag: 'Added',
    });
    expect(formatted).toContain('Progress\n- Chốt giá gói A\n- [Added · 2:05] Khách hẹn thứ Sáu');
    expect(formatted).toContain('Plan\n- Gửi hợp đồng');
    expect(formatted).not.toContain('\u200f');

    const emptySection = formatNotesPreviewPlainText(
      [{ key: 'progress', lines: [{ own: true, text: '\u200f\u0007  ', seconds: null }] }],
      { sectionHeadingOf: () => 'Progress' },
    );
    expect(emptySection).toBe('');
  });

  it('summarizes and formats notes-to-minutes draft without leaking raw UUIDs or bidi chars', () => {
    const answer: NotesMinutesAnswer = {
      state: 'drafted',
      runId: RUN_1,
      errorCode: null,
      summary: 'Chốt ngân sách\u202e quý 4.\nGiữ nguyên đơn giá.',
      decisions: [{ text: 'Duyệt gói 15 triệu', noteLine: 1 }],
      items: [
        { title: 'Gửi báo giá', who: MEETING_1, when: 'Thứ Sáu', noteLine: 2 },
        { title: 'Đặt lịch họp', who: 'Chị Lan', when: '', noteLine: 3 },
      ],
      dropped: 0,
    };
    expect(summarizeNotesMinutesDraft(answer)).toEqual({
      hasSummary: true,
      decisions: 1,
      items: 2,
      totalSections: 3,
    });
    const text = formatNotesMinutesPlainText(answer, {
      summaryHeading: 'Summary',
      decisionsHeading: 'Decisions',
      itemsHeading: 'Action items',
      unassignedLabel: 'Unassigned',
      citeLine: (line) => `Line #${line}`,
    });
    expect(text).toContain('Summary\nChốt ngân sách quý 4.\nGiữ nguyên đơn giá.');
    expect(text).toContain('- Duyệt gói 15 triệu (Line #1)');
    expect(text).toContain('- [ ] Gửi báo giá (Unassigned · Thứ Sáu · Line #2)');
    expect(text).toContain('- [ ] Đặt lịch họp (Chị Lan · Line #3)');
    expect(text).not.toContain(MEETING_1);
    expect(text).not.toContain(RUN_1);
    expect(text).not.toContain('\u202e');
  });

  it('canonicalizes OpenFocusAsk keys and formats Top-5 checklists identically for vy and rules', () => {
    const k1 = canonicalOpenFocusAskKey('acme', { q: '  invoice ', overdueOnly: true, partyId: MEETING_1 });
    const k2 = canonicalOpenFocusAskKey('acme', { partyId: MEETING_1, overdueOnly: true, q: 'invoice', dealId: undefined });
    const k3 = canonicalOpenFocusAskKey('acme', { partyId: MEETING_1, overdueOnly: false, q: 'invoice' });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);

    const picks = [
      makePick(PICK_1, { title: 'Collect payment', overdue: true, assigned: false, reason: 'Overdue and unassigned.' }),
      makePick(PICK_2, { title: 'Send contract', overdue: false, assigned: true, whenDate: '2026-12-20', reason: null }),
    ];
    expect(countOpenFocusPicks(picks)).toEqual({ all: 2, overdue: 1, unassigned: 1 });
    expect(filterOpenFocusPicks(picks, 'overdue')).toHaveLength(1);
    expect(filterOpenFocusPicks(picks, 'unassigned')).toHaveLength(1);

    const rulesAnswer: OpenFocusAnswer = {
      by: 'rules',
      why: 'off',
      picks: picks.map((p) => ({ ...p, reason: null })),
      rows: 2,
      offered: 0,
      more: false,
      dropped: 0,
    };
    const checklist = formatOpenFocusChecklistPlainText(rulesAnswer, {
      heading: 'Order by rules',
      overdueLabel: 'Overdue',
      unassignedLabel: 'Unassigned',
      dueLabel: (d) => `Due: ${d}`,
      meetingLabel: (m) => `Meeting: ${m}`,
    });
    expect(checklist).toContain('Order by rules');
    expect(checklist).toContain('1. [ ] Collect payment (Overdue · Due: 2026-12-12 · Unassigned · Meeting: Weekly Ops)');
    expect(checklist).toContain('2. [ ] Send contract (Due: 2026-12-20 · Meeting: Weekly Ops)');
    expect(checklist).not.toContain(PICK_1);
    expect(checklist).not.toContain(MEETING_1);

    const skippedTitleChecklist = formatOpenFocusChecklistPlainText(
      {
        ...rulesAnswer,
        picks: [
          makePick(PICK_1, { title: '\u200f  ', reason: null }),
          makePick(PICK_2, { title: 'Valid follow-up', overdue: false, assigned: true, whenDate: null, reason: null }),
        ],
      },
      {
        heading: 'Order by rules',
        overdueLabel: 'Overdue',
        unassignedLabel: 'Unassigned',
        dueLabel: (d) => `Due: ${d}`,
        meetingLabel: (m) => `Meeting: ${m}`,
      },
    );
    expect(skippedTitleChecklist).toContain('1. [ ] Valid follow-up');
    expect(skippedTitleChecklist).not.toContain('2. [ ]');
  });

  it('builds safe transcript file metadata and 2-line preview', () => {
    expect(formatFileSizeLabel(512)).toBe('512 B');
    expect(formatFileSizeLabel(1536)).toBe('1.5 KB');
    expect(formatFileSizeLabel(1048575)).toBe('1 MB');
    expect(formatFileSizeLabel(2 * 1024 * 1024)).toBe('2 MB');

    const extracted = extractTranscriptPreviewLines('\nLan: Chào nhóm\u202e\nMinh: Bắt đầu họp\nAn: Dòng 3', 2, 100);
    expect(extracted).toEqual({
      lines: ['Lan: Chào nhóm', 'Minh: Bắt đầu họp'],
      totalNonEmptyLines: 3,
      truncated: true,
    });

    const summary = buildTranscriptFileSummary(
      {
        name: 'hop_tuan_12.docx',
        format: 'txt',
        text: 'Lan: Chào nhóm\nMinh: Bắt đầu họp\nAn: Dòng 3',
        count: 3,
        estimated: true,
      },
      4096,
    );
    expect(summary).toEqual({
      name: 'hop_tuan_12.docx',
      formatLabel: 'DOCX',
      sizeLabel: '4 KB',
      linesCount: 3,
      previewLines: ['Lan: Chào nhóm', 'Minh: Bắt đầu họp'],
      truncated: true,
    });
  });

  it('strips Unicode control, format, invisible, tag, and lone surrogate chars, normalizes line breaks and Vietnamese NFD to NFC (#10758)', () => {
    const nfd = 'Họp tuần Tiếng Việt'.normalize('NFD');
    expect(nfd).not.toBe('Họp tuần Tiếng Việt');
    expect(stripUnsafeChars(nfd, false)).toBe('Họp tuần Tiếng Việt');
    expect(stripUnsafeChars('e\u200b\u0302', false)).toBe('ê');

    const dirty =
      'A\u0000\u0007\u007f\u008f\u00ad\u034f\u061c\u200b\u200c\u200d\u200e\u200f\u202e\u2060\u2066\ufeff' +
      '\ud800\u{e0000}\u{e0001}\u{e0020}\u{e007f}B\udfff😀';
    expect(stripUnsafeChars(dirty, false)).toBe('AB😀');
    expect(sanitizeWorkbenchInline(dirty)).toBe('AB😀');

    expect(stripUnsafeChars('L1\u2028L2\u2029L3\u0085L4\r\nL5', true)).toBe('L1\nL2\nL3\nL4\nL5');
    expect(sanitizeWorkbenchInline('L1\u2028L2\u2029L3\u0085L4')).toBe('L1 L2 L3 L4');
    expect(sanitizeWorkbenchMultiline(`${nfd}\u2028Dòng 2\u00a0  \u2029\u200b  `)).toBe(
      'Họp tuần Tiếng Việt\nDòng 2',
    );
    expect(sanitizeWorkbenchInline(null)).toBe('');
    expect(sanitizeWorkbenchMultiline(undefined)).toBe('');
  });

  it('scrubs raw and zero-width-obfuscated UUIDs consistently across all plain-text formatters and clipboard helper (#10758)', async () => {
    const obfuscatedMeeting = '0000\u200b0000-0000-\u20604000-8000-\ufeff000000009881';
    const obfuscatedRun = '11111111-\u00ad1111-4111-\u034f8111-11111111\u{e0020}1111';
    const obfuscatedPick = '22222222-2222-\u200d4222-8222-222222222221';

    expect(
      formatNotesPlainText(
        `Ghi chú ${obfuscatedMeeting}\n   Giữ thụt lề\n${obfuscatedRun}\nXong (${PICK_1})`,
      ),
    ).toBe('Ghi chú\n   Giữ thụt lề\n\nXong');

    const previewOut = formatNotesPreviewPlainText(
      [
        {
          key: 'progress',
          lines: [
            { own: true, text: `Chốt đơn (${obfuscatedMeeting})`, seconds: null },
            { own: true, text: obfuscatedRun, seconds: null },
            { own: false, text: `Nhắc khách ${obfuscatedPick}`, seconds: 65 },
          ],
        },
      ],
      {
        sectionHeadingOf: () => `Tiến độ ${obfuscatedMeeting}`,
        addedTag: `Vy ${obfuscatedRun}`,
      },
    );
    expect(previewOut).toBe('Tiến độ\n- Chốt đơn\n- [Vy · 1:05] Nhắc khách');
    expect(previewOut).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i);

    const minutesOut = formatNotesMinutesPlainText(
      {
        summary: `Tóm tắt ${obfuscatedMeeting}\n${obfuscatedRun}`,
        decisions: [
          { text: `Duyệt gói (${obfuscatedPick})`, noteLine: 1 },
          { text: obfuscatedRun, noteLine: 2 },
        ],
        items: [
          { title: `Gửi hợp đồng ${obfuscatedMeeting}`, who: obfuscatedRun, when: `Thứ 6 ${obfuscatedPick}`, noteLine: 3 },
          { title: obfuscatedPick, who: 'Chị Lan', when: '', noteLine: 4 },
        ],
      },
      {
        summaryHeading: `Summary ${obfuscatedMeeting}`,
        decisionsHeading: 'Decisions',
        itemsHeading: 'Items',
        unassignedLabel: 'Unassigned',
        citeLine: (line) => `Line #${line} ${obfuscatedRun}`,
      },
    );
    expect(minutesOut).toBe(
      'Summary\nTóm tắt\n\nDecisions\n- Duyệt gói (Line #1)\n\nItems\n- [ ] Gửi hợp đồng (Unassigned · Thứ 6 · Line #3)',
    );
    expect(minutesOut).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i);

    const focusOut = formatOpenFocusChecklistPlainText(
      {
        by: 'vy',
        why: null,
        picks: [
          makePick(PICK_1, { title: obfuscatedPick, reason: null }),
          makePick(PICK_2, {
            title: `Thu công nợ ${obfuscatedMeeting}`,
            meetingTitle: `Họp tuần (${obfuscatedRun})`,
            whenDate: '2026-12-20',
            reason: `Quá hạn ${obfuscatedPick}`,
          }),
        ],
        rows: 2,
        offered: 2,
        more: false,
        dropped: 0,
      },
      {
        heading: `Ưu tiên ${obfuscatedRun}`,
        overdueLabel: 'Overdue',
        unassignedLabel: 'Unassigned',
        dueLabel: (d) => `Due: ${d}`,
        meetingLabel: (m) => `Meeting: ${m}`,
      },
    );
    expect(focusOut).toBe('Ưu tiên\n1. [ ] Thu công nợ (Due: 2026-12-20 · Meeting: Họp tuần)\n   Quá hạn');
    expect(focusOut).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i);

    const copied: string[] = [];
    expect(
      await copyWorkbenchText(obfuscatedMeeting, async (value) => {
        copied.push(value);
        return true;
      }),
    ).toBe(false);
    expect(copied).toEqual([]);
    expect(
      await copyWorkbenchText(`Copy ${obfuscatedRun}`, async (value) => {
        copied.push(value);
        return true;
      }),
    ).toBe(true);
    expect(copied).toEqual(['Copy']);
  });

  it('enforces finite numeric bounds across char budget, clock formatting, preview extraction, file summary, and noteLine (#10758)', () => {
    for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const budget = getNotesCharBudget('Xin chào', badMax);
      expect(budget.max).toBe(NOTES_BODY_MAX);
      expect(Number.isFinite(budget.used)).toBe(true);
      expect(Number.isFinite(budget.remaining)).toBe(true);
      expect(Number.isFinite(budget.percent)).toBe(true);
    }
    const zeroMax = getNotesCharBudget('AB', 0);
    expect(zeroMax).toEqual({
      used: 2,
      max: 1,
      remaining: 0,
      percent: 100,
      nearLimit: true,
      atLimit: true,
      tone: 'limit',
    });
    const negMax = getNotesCharBudget('', -50);
    expect(negMax.max).toBe(1);
    expect(negMax.remaining).toBe(1);
    expect(negMax.percent).toBe(0);

    const clockSpy = vi.fn((s: number) => `t=${s}`);
    const clockPreview = formatNotesPreviewPlainText(
      [
        {
          key: 'progress',
          lines: [
            { own: false, text: 'Missing time', seconds: Number.NaN },
            { own: false, text: 'Unbounded time', seconds: Number.POSITIVE_INFINITY },
            { own: false, text: 'Negative time', seconds: -12 },
            { own: false, text: 'Zero time', seconds: 0 },
            { own: false, text: 'Hour time', seconds: 3661 },
            { own: false, text: 'Huge time', seconds: 1e12 },
          ],
        },
      ],
      { addedTag: 'Added' },
    );
    expect(clockPreview).toBe(
      '- [Added] Missing time\n- [Added] Unbounded time\n- [Added] Negative time\n- [Added · 0:00] Zero time\n- [Added · 1:01:01] Hour time\n- [Added · 99:59:59] Huge time',
    );
    expect(clockPreview).not.toContain('NaN');
    expect(clockPreview).not.toContain('Infinity');

    formatNotesPreviewPlainText(
      [
        {
          key: 'progress',
          lines: [
            { own: false, text: 'Skip bad', seconds: Number.NaN },
            { own: false, text: 'Skip neg', seconds: -1 },
            { own: false, text: 'Valid capped', seconds: 1e12 },
          ],
        },
      ],
      { formatClock: clockSpy },
    );
    expect(clockSpy).toHaveBeenCalledTimes(1);
    expect(clockSpy).toHaveBeenCalledWith(99 * 3600 + 59 * 60 + 59);

    const invisibleText =
      'Dòng 1\u2028\u200b\u2060\ufeff\u00ad\u034f\ud800\u{e0020}\u00a0\u2029Dòng 2\u0085\u200b\u202e\u0007  ';
    expect(extractTranscriptPreviewLines(invisibleText, Number.NaN, Number.POSITIVE_INFINITY)).toEqual({
      lines: ['Dòng 1', 'Dòng 2'],
      totalNonEmptyLines: 2,
      truncated: false,
    });
    expect(extractTranscriptPreviewLines('Line 1\nLine 2\nLine 3', -5, Number.NaN)).toEqual({
      lines: ['Line 1'],
      totalNonEmptyLines: 3,
      truncated: true,
    });

    const badSummary = buildTranscriptFileSummary(
      {
        name: '\u200b  ',
        format: 'txt',
        text: 'Dòng 1\n\u200b\u00a0',
        count: Number.NaN,
        estimated: false,
      },
      Number.NEGATIVE_INFINITY,
    );
    expect(badSummary.name).toBe('transcript.txt');
    expect(badSummary.linesCount).toBe(0);
    expect(badSummary.truncated).toBe(false);
    expect(
      buildTranscriptFileSummary({
        name: 'a.txt',
        format: 'txt',
        text: 'Dòng 1',
        count: -4,
        estimated: false,
      }).linesCount,
    ).toBe(0);
    expect(
      buildTranscriptFileSummary({
        name: 'a.txt',
        format: 'txt',
        text: 'Dòng 1',
        count: undefined as unknown as number,
        estimated: false,
      }).linesCount,
    ).toBe(0);
    expect(
      buildTranscriptFileSummary({
        name: 'a.txt',
        format: 'txt',
        text: 'Dòng 1',
        count: 3.9,
        estimated: false,
      }).linesCount,
    ).toBe(3);
    expect(formatFileSizeLabel(Number.NaN)).toBe('0 B');
    expect(formatFileSizeLabel(Number.POSITIVE_INFINITY)).toBe('0 B');

    const citeSpy = vi.fn((line: number) => `L${line}`);
    const badCiteOut = formatNotesMinutesPlainText(
      {
        summary: '',
        decisions: [
          { text: 'Invalid line', noteLine: Number.NaN },
          { text: 'Zero line', noteLine: 0 },
          { text: 'Negative line', noteLine: -3 },
          { text: 'Float line', noteLine: 2.9 },
        ],
        items: [{ title: 'Unbounded item', who: '', when: '', noteLine: Number.POSITIVE_INFINITY }],
      },
      {
        summaryHeading: 'Summary',
        decisionsHeading: 'Decisions',
        itemsHeading: 'Items',
        unassignedLabel: '',
        citeLine: citeSpy,
      },
    );
    expect(citeSpy).toHaveBeenCalledTimes(1);
    expect(citeSpy).toHaveBeenCalledWith(2);
    expect(badCiteOut).toContain('- Float line (L2)');
    expect(badCiteOut).not.toContain('NaN');
    expect(badCiteOut).not.toContain('Infinity');
  });

  it('recovers deterministically from throwing callbacks, rejects impossible Gregorian dates, and catches clipboard errors (#10758)', async () => {
    const previewRes = formatNotesPreviewPlainText(
      [
        {
          key: 'progress',
          lines: [{ own: false, text: 'Recovered line', seconds: 125 }],
        },
        {
          key: MEETING_1,
          lines: [{ own: true, text: 'Uuid key fallback omitted', seconds: null }],
        },
      ],
      {
        sectionHeadingOf: () => {
          throw new Error('heading boom');
        },
        formatClock: () => {
          throw new Error('clock boom');
        },
      },
    );
    expect(previewRes).toBe('progress\n- [2:05] Recovered line\n\n- Uuid key fallback omitted');

    const minutesRes = formatNotesMinutesPlainText(
      {
        summary: 'Tóm tắt',
        decisions: [{ text: 'Chốt giá', noteLine: 1 }],
        items: [{ title: 'Gửi file', who: 'Lan', when: 'Mai', noteLine: 2 }],
      },
      {
        summaryHeading: 'Summary',
        decisionsHeading: 'Decisions',
        itemsHeading: 'Items',
        unassignedLabel: 'Unassigned',
        citeLine: () => {
          throw new Error('cite boom');
        },
      },
    );
    expect(minutesRes).toBe('Summary\nTóm tắt\n\nDecisions\n- Chốt giá\n\nItems\n- [ ] Gửi file (Lan · Mai)');

    const dateSpy = vi.fn((iso: string) => `fmt:${iso}`);
    const invalidDatesRes = formatOpenFocusChecklistPlainText(
      {
        by: 'rules',
        why: 'off',
        picks: [
          makePick(PICK_1, { title: 'Impossible Feb 31', whenDate: '2026-02-31' }),
          makePick(PICK_2, { title: 'Non-leap Feb 29', whenDate: '2026-02-29' }),
          makePick(PICK_3, { title: 'Year under 100', whenDate: '0099-12-31' }),
          makePick(RUN_1, { title: 'Valid leap day', whenDate: '2024-02-29' }),
        ],
        rows: 4,
        offered: 0,
        more: false,
        dropped: 0,
      },
      {
        heading: 'Focus',
        overdueLabel: 'Overdue',
        unassignedLabel: 'Unassigned',
        dueLabel: (d) => `Due: ${d}`,
        meetingLabel: (m) => `Meeting: ${m}`,
        formatDate: dateSpy,
      },
    );
    expect(dateSpy).toHaveBeenCalledTimes(1);
    expect(dateSpy).toHaveBeenCalledWith('2024-02-29');
    expect(invalidDatesRes).not.toContain('2026-02-31');
    expect(invalidDatesRes).not.toContain('2026-02-29');
    expect(invalidDatesRes).not.toContain('0099-12-31');
    expect(invalidDatesRes).toContain('Due: fmt:2024-02-29');

    const throwingFocusRes = formatOpenFocusChecklistPlainText(
      {
        by: 'rules',
        why: 'off',
        picks: [makePick(PICK_1, { title: 'Fallback labels', whenDate: '2026-12-20', meetingTitle: 'Ops Sync' })],
        rows: 1,
        offered: 0,
        more: false,
        dropped: 0,
      },
      {
        heading: 'Focus',
        overdueLabel: 'Overdue',
        unassignedLabel: 'Unassigned',
        formatDate: () => {
          throw new Error('date boom');
        },
        dueLabel: () => {
          throw new Error('due boom');
        },
        meetingLabel: () => {
          throw new Error('meeting boom');
        },
      },
    );
    expect(throwingFocusRes).toBe('Focus\n1. [ ] Fallback labels (2026-12-20 · Ops Sync)');

    expect(
      await copyWorkbenchText('Valid text', () => {
        throw new Error('sync clipboard failure');
      }),
    ).toBe(false);
    expect(
      await copyWorkbenchText('Valid text', async () => {
        throw new Error('async clipboard failure');
      }),
    ).toBe(false);
  });

  it('keeps draft counts consistent with visible output, defaults unknown filters to all, and canonicalizes OpenFocusAsk keys (#10758)', () => {
    const draft: Pick<NotesMinutesAnswer, 'summary' | 'decisions' | 'items'> = {
      summary: `\u200b${MEETING_1}`,
      decisions: [
        { text: '  \u200b\ud800 ', noteLine: 1 },
        { text: RUN_1, noteLine: 2 },
        { text: 'Chốt tiến độ', noteLine: 3 },
      ],
      items: [
        { title: '', who: 'Lan', when: '', noteLine: 4 },
        { title: `0000\u200b0000-0000-4000-8000-000000009881`, who: 'Lan', when: '', noteLine: 5 },
        { title: 'Gửi biên bản', who: 'Lan', when: 'Thứ 6', noteLine: 6 },
      ],
    };
    const counts = summarizeNotesMinutesDraft(draft);
    expect(counts).toEqual({ hasSummary: false, decisions: 1, items: 1, totalSections: 2 });
    const plain = formatNotesMinutesPlainText(draft, {
      summaryHeading: 'Summary',
      decisionsHeading: 'Decisions',
      itemsHeading: 'Items',
      unassignedLabel: 'Unassigned',
    });
    expect(plain.split('\n\n')).toHaveLength(counts.totalSections);
    expect(plain).not.toContain('Summary');

    const previewSections: NotesPreview['enhanced']['sections'] = [
      {
        key: 'progress',
        lines: [
          { own: true, text: 'Own', seconds: null },
          { own: false, text: 'Added', seconds: 10 },
        ],
      },
    ];
    expect(filterNotesPreviewSections(previewSections, 'unexpected' as NotesPreviewFilter)).toEqual(previewSections);

    const picks = [
      makePick(PICK_1, { overdue: true, assigned: true }),
      makePick(PICK_2, { overdue: false, assigned: false }),
    ];
    expect(filterOpenFocusPicks(picks, 'unexpected' as OpenFocusFilter)).toEqual(picks);

    const keyA = canonicalOpenFocusAskKey('  ACME\u200b ', {
      q: `  ${'Họp   tuần'.normalize('NFD')}\u200b\u2028Tiếng\tViệt  `,
      partyId: `  ${MEETING_1.toUpperCase()} `,
      dealId: '   ',
      projectId: '\u200b',
      ownerScope: 'mine',
      overdueOnly: true,
    });
    const keyB = canonicalOpenFocusAskKey('acme', {
      overdueOnly: true,
      ownerScope: 'mine',
      partyId: MEETING_1.toLowerCase(),
      dealId: undefined,
      q: 'Họp tuần Tiếng Việt',
    });
    expect(keyA).toBe(keyB);
  });
});

describe('mounted component cross-meeting isolation and workbench flows (#9880)', () => {
  beforeEach(() => {
    mocks.client.clear();
    mocks.copiedTexts.length = 0;
    mocks.copyShouldSucceed = true;
    mocks.notesSaveCalls.length = 0;
    mocks.notesSaveHandler = null;
    mocks.enhanceCalls.length = 0;
    mocks.enhanceHandler = null;
    mocks.copySummaryCalls.length = 0;
    mocks.copySummaryHandler = null;
    mocks.notesMinutesWriteCalls.length = 0;
    mocks.notesMinutesWriteHandler = null;
    mocks.notesMinutesApplyCalls.length = 0;
    mocks.notesMinutesApplyHandler = null;
    mocks.openFocusPickCalls.length = 0;
    mocks.openFocusPickHandler = null;
    mocks.docxDownloadCalls.length = 0;
    mocks.docxDownloadHandler = null;
    mocks.attachCalls.length = 0;
    mocks.extractFn.mockReset();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('MeetingNotes: isolates drafts and in-flight saves across meetingId switches, supports Ctrl+S, discard, char budget, and copy', async () => {
    mocks.client.setQueryData(['meetings', 'results', 'notesGet', { meetingId: MEETING_1 }], {
      meetingId: MEETING_1,
      body: 'Saved M1',
      updatedAt: '2026-12-18T08:00:00.000Z',
    });
    mocks.client.setQueryData(['meetings', 'results', 'summaryStatus', { meetingId: MEETING_1 }], {
      meetingId: MEETING_1,
      enabled: false,
      reason: 'off',
    });
    mocks.client.setQueryData(['meetings', 'results', 'notesGet', { meetingId: MEETING_2 }], {
      meetingId: MEETING_2,
      body: 'Saved M2',
      updatedAt: '2026-12-18T09:00:00.000Z',
    });
    mocks.client.setQueryData(['meetings', 'results', 'summaryStatus', { meetingId: MEETING_2 }], {
      meetingId: MEETING_2,
      enabled: false,
      reason: 'off',
    });

    const pendingSave = deferred<{ meetingId: string; saved: boolean; updatedAt: string | null }>();
    mocks.notesSaveHandler = () => pendingSave.promise;

    const { container, render } = await mountNode(<MeetingNotes meetingId={MEETING_1} />, 'en');
    const textarea = container.querySelector('textarea')!;
    expect(readTextareaValue(textarea)).toBe('Saved M1');

    // Type enough astral emoji to cross >= 85% warning threshold.
    await act(async () => {
      setFieldValue(textarea, '😀'.repeat(5100));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-notes-char-count"]')?.getAttribute('data-tone')).toBe('warning');
    expect(container.querySelector('[data-testid="meeting-notes-discard"]')).not.toBeNull();

    // Discard restores saved M1 text.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-notes-discard"]'));
      await flushMicrotasks();
    });
    expect(readTextareaValue(textarea)).toBe('Saved M1');
    expect(container.querySelector('[data-testid="meeting-notes-discard"]')).toBeNull();

    // Edit M1: Ctrl+Shift+S and IME keyCode 229 must be ignored, while plain Ctrl+S triggers save.
    await act(async () => {
      setFieldValue(textarea, 'Draft M1 line 1\nDraft M1 line 2');
      await flushMicrotasks();
    });
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 's', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      textarea.dispatchEvent({ type: 'keydown', key: 's', ctrlKey: true, keyCode: 229, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(mocks.notesSaveCalls).toHaveLength(0);
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 's', ctrlKey: true, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(mocks.notesSaveCalls).toHaveLength(1);
    expect(mocks.notesSaveCalls[0]).toEqual({
      meetingId: MEETING_1,
      body: 'Draft M1 line 1\nDraft M1 line 2',
      basedOn: '2026-12-18T08:00:00.000Z',
    });

    // Switch to M2 while M1 save is in flight.
    await render(<MeetingNotes meetingId={MEETING_2} />);
    expect(readTextareaValue(container.querySelector('textarea'))).toBe('Saved M2');

    // Resolve M1 save: cache for M1 updates, M2 cache and textarea remain completely untouched.
    await act(async () => {
      pendingSave.resolve({ meetingId: MEETING_1, saved: true, updatedAt: '2026-12-18T10:05:00.000Z' });
      await flushMicrotasks();
    });
    expect(readTextareaValue(container.querySelector('textarea'))).toBe('Saved M2');
    expect(mocks.client.getQueryData(['meetings', 'results', 'notesGet', { meetingId: MEETING_2 }])).toEqual({
      meetingId: MEETING_2,
      body: 'Saved M2',
      updatedAt: '2026-12-18T09:00:00.000Z',
    });
    expect(mocks.client.getQueryData(['meetings', 'results', 'notesGet', { meetingId: MEETING_1 }])).toEqual({
      meetingId: MEETING_1,
      body: 'Draft M1 line 1\nDraft M1 line 2',
      updatedAt: '2026-12-18T10:05:00.000Z',
    });

    // Copy notes copies M2 text and announces polite status.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-notes-copy"]'));
      await flushMicrotasks();
    });
    expect(mocks.copiedTexts).toEqual(['Saved M2']);
    expect(container.querySelector('[data-testid="meeting-notes-copy-status"]')?.textContent).toBe(en.meetings.notes.workbench.copied);
  });

  it('NotesPreviewPanel: filters All/Own/Added lines and copies filtered preview text', async () => {
    const preview: NotesPreview = {
      meetingId: MEETING_1,
      runId: RUN_1,
      template: 'briefing',
      dropped: 0,
      enhanced: {
        sections: [
          {
            key: 'progress',
            lines: [
              { own: true, text: 'Own line A', seconds: null },
              { own: false, text: 'Expanded line B', seconds: 65 },
            ],
          },
        ],
      },
    };
    mocks.client.setQueryData(['meetings', 'results', 'enhancePreview', { meetingId: MEETING_1, runId: RUN_1 }], preview);

    const { container } = await mountNode(
      <NotesPreviewPanel meetingId={MEETING_1} runId={RUN_1} onCopied={() => undefined} />,
      'en',
    );
    expect(container.querySelectorAll('li[data-own]')).toHaveLength(2);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-preview-filter-added"]'));
      await flushMicrotasks();
    });
    const addedItems = container.querySelectorAll('li[data-own]');
    expect(addedItems).toHaveLength(1);
    expect(addedItems[0]?.getAttribute('data-own')).toBe('false');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-preview-copy"]'));
      await flushMicrotasks();
    });
    expect(mocks.copiedTexts).toHaveLength(1);
    expect(mocks.copiedTexts[0]).toContain('Expanded line B');
    expect(mocks.copiedTexts[0]).not.toContain('Own line A');
    expect(container.querySelector('[data-testid="notes-preview-copy-status"]')?.textContent).toBe(en.meetings.notes.workbench.copied);
  });

  it('MeetingNotes: blocks synchronous double-click and double Ctrl+S saves, scopes invalidations to active meetingId, and resets lock on settle/switch (#10162)', async () => {
    mocks.client.setQueryData(['meetings', 'results', 'notesGet', { meetingId: MEETING_1 }], {
      meetingId: MEETING_1,
      body: 'Saved M1',
      updatedAt: '2026-12-18T08:00:00.000Z',
    });
    mocks.client.setQueryData(['meetings', 'results', 'summaryStatus', { meetingId: MEETING_1 }], {
      meetingId: MEETING_1,
      enabled: false,
      reason: 'off',
    });
    mocks.client.setQueryData(['meetings', 'notesMinutes', 'status', { meetingId: MEETING_1 }], {
      meetingId: MEETING_1,
      available: true,
      reason: null,
      estimate: null,
    });
    mocks.client.setQueryData(['meetings', 'results', 'notesGet', { meetingId: MEETING_2 }], {
      meetingId: MEETING_2,
      body: 'Saved M2',
      updatedAt: '2026-12-18T09:00:00.000Z',
    });
    mocks.client.setQueryData(['meetings', 'results', 'summaryStatus', { meetingId: MEETING_2 }], {
      meetingId: MEETING_2,
      enabled: false,
      reason: 'off',
    });
    mocks.client.setQueryData(['meetings', 'notesMinutes', 'status', { meetingId: MEETING_2 }], {
      meetingId: MEETING_2,
      available: true,
      reason: null,
      estimate: null,
    });

    const invalidateSpy = vi.spyOn(mocks.client, 'invalidateQueries');
    try {
      const pendingSave1 = deferred<{ meetingId: string; saved: boolean; updatedAt: string | null }>();
      mocks.notesSaveHandler = () => pendingSave1.promise;

      const { container, render } = await mountNode(<MeetingNotes meetingId={MEETING_1} />, 'en');
      const textarea = container.querySelector('textarea')!;

      await act(async () => {
        setFieldValue(textarea, 'Updated note M1');
        await flushMicrotasks();
      });

      // Fire two Ctrl+S shortcuts and a Save button click synchronously before React re-renders.
      await act(async () => {
        textarea.dispatchEvent({ type: 'keydown', key: 's', ctrlKey: true, bubbles: true, cancelable: true });
        textarea.dispatchEvent({ type: 'keydown', key: 's', ctrlKey: true, bubbles: true, cancelable: true });
        clickNode(container.querySelector('[data-testid="meeting-notes-save"]'));
        await flushMicrotasks();
      });
      expect(mocks.notesSaveCalls).toHaveLength(1);
      expect(container.querySelector('[data-testid="meeting-notes-save"]')?.hasAttribute('disabled')).toBe(true);

      // Resolving save invalidates only MEETING_1 queries and releases the lock.
      await act(async () => {
        pendingSave1.resolve({ meetingId: MEETING_1, saved: true, updatedAt: '2026-12-18T10:01:00.000Z' });
        await flushMicrotasks();
      });
      const saveInvKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
      expect(saveInvKeys).toContainEqual(['meetings', 'results', 'notesGet', { meetingId: MEETING_1 }]);
      expect(saveInvKeys).toContainEqual(['meetings', 'notesMinutes', 'status', { meetingId: MEETING_1 }]);
      expect(saveInvKeys).not.toContainEqual(['meetings', 'results', 'notesGet']);
      expect(saveInvKeys).not.toContainEqual(['meetings', 'notesMinutes', 'status']);
      expect(mocks.client.getQueryState(['meetings', 'results', 'notesGet', { meetingId: MEETING_1 }])?.isInvalidated).toBe(true);
      expect(mocks.client.getQueryState(['meetings', 'results', 'notesGet', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
      expect(mocks.client.getQueryState(['meetings', 'notesMinutes', 'status', { meetingId: MEETING_1 }])?.isInvalidated).toBe(true);
      expect(mocks.client.getQueryState(['meetings', 'notesMinutes', 'status', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);

      // Lock is released on settle so a subsequent edit saves cleanly.
      mocks.notesSaveHandler = null;
      await act(async () => {
        setFieldValue(textarea, 'Second edit M1');
        await flushMicrotasks();
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-notes-save"]'));
        await flushMicrotasks();
      });
      expect(mocks.notesSaveCalls).toHaveLength(2);

      // Stale reload invalidates notesGet scoped strictly to MEETING_1.
      mocks.client.setQueryData(['meetings', 'results', 'notesGet', { meetingId: MEETING_1 }], {
        meetingId: MEETING_1,
        body: 'Second edit M1',
        updatedAt: '2026-12-18T10:02:00.000Z',
      });
      mocks.notesSaveHandler = async () => {
        throw Object.assign(new Error('NOTES_STALE'), { code: 'NOTES_STALE' });
      };
      await act(async () => {
        setFieldValue(textarea, 'Stale edit M1');
        await flushMicrotasks();
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-notes-save"]'));
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="meeting-notes-reload"]')).not.toBeNull();

      invalidateSpy.mockClear();
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-notes-reload"]'));
        await flushMicrotasks();
      });
      const reloadInvKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
      expect(reloadInvKeys).toEqual([['meetings', 'results', 'notesGet', { meetingId: MEETING_1 }]]);
      expect(mocks.client.getQueryState(['meetings', 'results', 'notesGet', { meetingId: MEETING_1 }])?.isInvalidated).toBe(true);
      expect(mocks.client.getQueryState(['meetings', 'results', 'notesGet', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);

      // Switching meetingId while M1 save is in flight releases the lock for M2, and M1 settling does not unlock M2's active save.
      const pendingM1Switch = deferred<{ meetingId: string; saved: boolean; updatedAt: string | null }>();
      const pendingM2Switch = deferred<{ meetingId: string; saved: boolean; updatedAt: string | null }>();
      mocks.notesSaveHandler = (input) => (input.meetingId === MEETING_1 ? pendingM1Switch.promise : pendingM2Switch.promise);

      await act(async () => {
        setFieldValue(container.querySelector('textarea')!, 'M1 in-flight before switch');
        await flushMicrotasks();
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-notes-save"]'));
        await flushMicrotasks();
      });
      const callsBeforeSwitch = mocks.notesSaveCalls.length;

      await render(<MeetingNotes meetingId={MEETING_2} />);
      const m2Textarea = container.querySelector('textarea')!;
      await act(async () => {
        setFieldValue(m2Textarea, 'M2 edit while M1 in flight');
        await flushMicrotasks();
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-notes-save"]'));
        await flushMicrotasks();
      });
      expect(mocks.notesSaveCalls).toHaveLength(callsBeforeSwitch + 1);

      // M1 settles while M2 save is still pending: M2's synchronous lock must remain held.
      await act(async () => {
        pendingM1Switch.resolve({ meetingId: MEETING_1, saved: true, updatedAt: '2026-12-18T10:05:00.000Z' });
        await flushMicrotasks();
      });
      await act(async () => {
        m2Textarea.dispatchEvent({ type: 'keydown', key: 's', ctrlKey: true, bubbles: true, cancelable: true });
        await flushMicrotasks();
      });
      expect(mocks.notesSaveCalls).toHaveLength(callsBeforeSwitch + 1);

      await act(async () => {
        pendingM2Switch.resolve({ meetingId: MEETING_2, saved: true, updatedAt: '2026-12-18T10:06:00.000Z' });
        await flushMicrotasks();
      });
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  it('MeetingNotes: blocks duplicate Vy enhance clicks, drops stale in-flight enhance after redactedEpoch increment, clears preview on note save, and invalidates scoped summaryStatus on settle (#10162)', async () => {
    mocks.client.setQueryData(['meetings', 'results', 'notesGet', { meetingId: MEETING_1 }], {
      meetingId: MEETING_1,
      body: 'Saved M1 for Vy',
      updatedAt: '2026-12-18T08:00:00.000Z',
    });
    mocks.client.setQueryData(['meetings', 'results', 'summaryStatus', { meetingId: MEETING_1 }], {
      meetingId: MEETING_1,
      enabled: true,
      reason: null,
    });
    mocks.client.setQueryData(['meetings', 'results', 'summaryStatus', { meetingId: MEETING_2 }], {
      meetingId: MEETING_2,
      enabled: true,
      reason: null,
    });
    const previewRun1: NotesPreview = {
      meetingId: MEETING_1,
      runId: RUN_1,
      template: 'general',
      dropped: 0,
      enhanced: { sections: [{ key: null, lines: [{ own: false, text: 'Pre-redaction Vy line', seconds: 10 }] }] },
    };
    const previewRun2: NotesPreview = {
      meetingId: MEETING_1,
      runId: RUN_2,
      template: 'general',
      dropped: 0,
      enhanced: { sections: [{ key: null, lines: [{ own: false, text: 'Post-redaction Vy line', seconds: 20 }] }] },
    };
    mocks.client.setQueryData(['meetings', 'results', 'enhancePreview', { meetingId: MEETING_1, runId: RUN_1 }], previewRun1);
    mocks.client.setQueryData(['meetings', 'results', 'enhancePreview', { meetingId: MEETING_1, runId: RUN_2 }], previewRun2);

    const invalidateSpy = vi.spyOn(mocks.client, 'invalidateQueries');
    try {
      const pendingEnhance1 = deferred<Summarized>();
      const pendingEnhance2 = deferred<Summarized>();
      const pendingEnhance3 = deferred<Summarized>();
      let enhanceIdx = 0;
      mocks.enhanceHandler = () => {
        enhanceIdx += 1;
        if (enhanceIdx === 1) return pendingEnhance1.promise;
        if (enhanceIdx === 2) return pendingEnhance2.promise;
        return pendingEnhance3.promise;
      };

      const { container, render } = await mountNode(<MeetingNotes meetingId={MEETING_1} redactedEpoch={0} />, 'en');

      // Synchronous double-click on Enhance sends only one metered AI call.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-notes-enhance"]'));
        clickNode(container.querySelector('[data-testid="meeting-notes-enhance"]'));
        await flushMicrotasks();
      });
      expect(mocks.enhanceCalls).toHaveLength(1);
      expect(container.querySelector('[data-testid="meeting-notes-enhance"]')?.hasAttribute('disabled')).toBe(true);

      // Incrementing redactedEpoch while enhance #1 is in flight invalidates the run and unlocks Enhance.
      await render(<MeetingNotes meetingId={MEETING_1} redactedEpoch={1} />);
      expect(container.querySelector('[data-testid="meeting-notes-enhance"]')?.hasAttribute('disabled')).toBe(false);

      // Resolving stale pre-redaction enhance #1 must NEVER render NotesPreviewPanel, and still refreshes scoped summaryStatus.
      await act(async () => {
        pendingEnhance1.resolve({ meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="notes-preview"]')).toBeNull();
      expect(container.textContent).not.toContain('Pre-redaction Vy line');
      expect(invalidateSpy.mock.calls.map((c) => c[0]?.queryKey)).toContainEqual([
        'meetings',
        'results',
        'summaryStatus',
        { meetingId: MEETING_1 },
      ]);
      expect(mocks.client.getQueryState(['meetings', 'results', 'summaryStatus', { meetingId: MEETING_1 }])?.isInvalidated).toBe(true);
      expect(mocks.client.getQueryState(['meetings', 'results', 'summaryStatus', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);

      // Overlapping redaction: stale enhance #2 settling while enhance #3 is in flight must not unlock enhance #3 or render #2.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-notes-enhance"]'));
        await flushMicrotasks();
      });
      expect(mocks.enhanceCalls).toHaveLength(2);
      await render(<MeetingNotes meetingId={MEETING_1} redactedEpoch={2} />);
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-notes-enhance"]'));
        await flushMicrotasks();
      });
      expect(mocks.enhanceCalls).toHaveLength(3);

      await act(async () => {
        pendingEnhance2.resolve({ meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="notes-preview"]')).toBeNull();
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-notes-enhance"]'));
        await flushMicrotasks();
      });
      expect(mocks.enhanceCalls).toHaveLength(3);

      // Resolving active post-redaction enhance #3 renders RUN_2 preview.
      await act(async () => {
        pendingEnhance3.resolve({ meetingId: MEETING_1, runId: RUN_2, state: 'ready', errorCode: null });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="notes-preview"]')).not.toBeNull();
      expect(container.textContent).toContain('Post-redaction Vy line');

      // Saving updated notes immediately clears the stale Vy preview so it cannot be copied over new notes.
      const textarea = container.querySelector('textarea')!;
      await act(async () => {
        setFieldValue(textarea, 'Updated notes after enhance');
        await flushMicrotasks();
      });
      await act(async () => {
        textarea.dispatchEvent({ type: 'keydown', key: 's', ctrlKey: true, bubbles: true, cancelable: true });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="notes-preview"]')).toBeNull();

      // Enhance failure also invalidates scoped summaryStatus and releases lock.
      mocks.client.setQueryData(['meetings', 'results', 'summaryStatus', { meetingId: MEETING_1 }], {
        meetingId: MEETING_1,
        enabled: true,
        reason: null,
      });
      invalidateSpy.mockClear();
      mocks.enhanceHandler = async () => {
        throw new Error('AI_BUDGET_EXHAUSTED');
      };
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-notes-enhance"]'));
        await flushMicrotasks();
      });
      expect(container.textContent).toContain('AI_BUDGET_EXHAUSTED');
      expect(invalidateSpy.mock.calls.map((c) => c[0]?.queryKey)).toEqual([
        ['meetings', 'results', 'summaryStatus', { meetingId: MEETING_1 }],
      ]);
      expect(mocks.client.getQueryState(['meetings', 'results', 'summaryStatus', { meetingId: MEETING_1 }])?.isInvalidated).toBe(true);
      expect(mocks.client.getQueryState(['meetings', 'results', 'summaryStatus', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);

      // Lock was released on error settle so a retry click immediately triggers enhance.
      mocks.enhanceHandler = async () => ({ meetingId: MEETING_1, runId: RUN_2, state: 'ready', errorCode: null });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-notes-enhance"]'));
        await flushMicrotasks();
      });
      expect(mocks.enhanceCalls).toHaveLength(5);
      expect(container.querySelector('[data-testid="notes-preview"]')).not.toBeNull();
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  it('NotesPreviewPanel: locks copySummary against rapid double-click, disables button while pending, and scopes invalidations to active meetingId (#10162)', async () => {
    const preview: NotesPreview = {
      meetingId: MEETING_1,
      runId: RUN_1,
      template: 'briefing',
      dropped: 0,
      enhanced: {
        sections: [{ key: 'progress', lines: [{ own: true, text: 'Own line A', seconds: null }] }],
      },
    };
    mocks.client.setQueryData(['meetings', 'results', 'enhancePreview', { meetingId: MEETING_1, runId: RUN_1 }], preview);
    mocks.client.setQueryData(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }], { candidates: [] });
    mocks.client.setQueryData(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_2 }], { candidates: [] });

    const onCopied = vi.fn();
    const invalidateSpy = vi.spyOn(mocks.client, 'invalidateQueries');
    try {
      const pendingCopy1 = deferred<{ meetingId: string; decisions: number; items: number; dropped: number }>();
      mocks.copySummaryHandler = () => pendingCopy1.promise;

      const { container } = await mountNode(
        <NotesPreviewPanel meetingId={MEETING_1} runId={RUN_1} onCopied={onCopied} />,
        'en',
      );

      // Synchronous double-click triggers only one copySummary mutation and disables the button while pending.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="notes-preview-copy-summary"]'));
        clickNode(container.querySelector('[data-testid="notes-preview-copy-summary"]'));
        await flushMicrotasks();
      });
      expect(mocks.copySummaryCalls).toHaveLength(1);
      expect(container.querySelector('[data-testid="notes-preview-copy-summary"]')?.hasAttribute('disabled')).toBe(true);

      // Error settle unlocks copyInFlightRef so retry works.
      await act(async () => {
        pendingCopy1.reject(new Error('Copy failed'));
        await flushMicrotasks();
      });
      expect(container.textContent).toContain('Copy failed');
      expect(container.querySelector('[data-testid="notes-preview-copy-summary"]')?.hasAttribute('disabled')).toBe(false);

      const pendingCopy2 = deferred<{ meetingId: string; decisions: number; items: number; dropped: number }>();
      mocks.copySummaryHandler = () => pendingCopy2.promise;
      await act(async () => {
        clickNode(container.querySelector('[data-testid="notes-preview-copy-summary"]'));
        await flushMicrotasks();
      });
      expect(mocks.copySummaryCalls).toHaveLength(2);

      await act(async () => {
        pendingCopy2.resolve({ meetingId: MEETING_1, decisions: 1, items: 1, dropped: 0 });
        await flushMicrotasks();
      });
      expect(onCopied).toHaveBeenCalledTimes(1);

      const copyInvKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
      expect(copyInvKeys).toContainEqual(['meetings', 'results', { meetingId: MEETING_1 }]);
      expect(copyInvKeys).toContainEqual(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }]);
      expect(copyInvKeys).not.toContainEqual(['meetings', 'results']);
      expect(copyInvKeys).not.toContainEqual(['meetings', 'transcript', 'redactCandidates']);
      expect(mocks.client.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }])?.isInvalidated).toBe(true);
      expect(mocks.client.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  it('MeetingNotesMinutes: resets preview on meetingId change, guards null runId apply, and supports copy & clear', async () => {
    const status1: NotesMinutesStatus = { meetingId: MEETING_1, available: true, reason: null, estimate: null };
    const status2: NotesMinutesStatus = { meetingId: MEETING_2, available: true, reason: null, estimate: null };
    mocks.client.setQueryData(['meetings', 'notesMinutes', 'status', { meetingId: MEETING_1 }], status1);
    mocks.client.setQueryData(['meetings', 'notesMinutes', 'status', { meetingId: MEETING_2 }], status2);

    const draft1: NotesMinutesAnswer = {
      state: 'drafted',
      runId: RUN_1,
      errorCode: null,
      summary: 'Summary for M1',
      decisions: [{ text: 'Decision M1', noteLine: 1 }],
      items: [{ title: 'Task M1', who: 'Lan', when: 'Friday', noteLine: 2 }],
      dropped: 0,
    };
    mocks.notesMinutesWriteHandler = async () => draft1;

    const { container, render } = await mountNode(<MeetingNotesMinutes meetingId={MEETING_1} />, 'en');

    // Run draft on M1.
    await act(async () => {
      clickNode(container.querySelector('button'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="notes-minutes-preview"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="notes-minutes-section-summary"]')?.textContent).toContain('1 decision');

    // Copy draft preview omits internal IDs and updates live status.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-minutes-copy"]'));
      await flushMicrotasks();
    });
    expect(mocks.copiedTexts[0]).toContain('Summary for M1');
    expect(mocks.copiedTexts[0]).not.toContain(RUN_1);
    expect(mocks.copiedTexts[0]).not.toContain(MEETING_1);
    expect(container.querySelector('[data-testid="notes-minutes-copy-status"]')?.textContent).toBe(en.meetings.notesMinutes.workbench.copied);

    // Switch to M2: M1 preview must disappear immediately.
    await render(<MeetingNotesMinutes meetingId={MEETING_2} />);
    expect(container.querySelector('[data-testid="notes-minutes-preview"]')).toBeNull();

    // Draft on M2 with runId: null must NOT set applied = true or call apply RPC.
    mocks.notesMinutesWriteHandler = async () => ({
      ...draft1,
      runId: null,
      summary: 'Summary M2 without runId',
    });
    await act(async () => {
      clickNode(container.querySelector('button'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="notes-minutes-preview"]')).not.toBeNull();
    // Apply button is disabled when runId is null, and Clear preview resets it.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-minutes-clear"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="notes-minutes-preview"]')).toBeNull();
    expect(mocks.notesMinutesApplyCalls).toHaveLength(0);
  });

  it('MeetingNotesMinutes: ignores stale apply resolution from a prior run after meeting switch + restart', async () => {
    const status1: NotesMinutesStatus = { meetingId: MEETING_1, available: true, reason: null, estimate: null };
    const status2: NotesMinutesStatus = { meetingId: MEETING_2, available: true, reason: null, estimate: null };
    mocks.client.setQueryData(['meetings', 'notesMinutes', 'status', { meetingId: MEETING_1 }], status1);
    mocks.client.setQueryData(['meetings', 'notesMinutes', 'status', { meetingId: MEETING_2 }], status2);

    const run2 = '11111111-1111-4111-8111-111111111112';
    let writeCount = 0;
    mocks.notesMinutesWriteHandler = async () => {
      writeCount += 1;
      return {
        state: 'drafted',
        runId: writeCount === 1 ? RUN_1 : run2,
        errorCode: null,
        summary: `Summary run ${writeCount}`,
        decisions: [{ text: 'Decision', noteLine: 1 }],
        items: [],
        dropped: 0,
      };
    };
    const pendingApply = deferred<{ meetingId: string; decisions: number; items: number; replaced: boolean; alreadyApplied: boolean }>();
    mocks.notesMinutesApplyHandler = () => pendingApply.promise;

    const { container, render } = await mountNode(<MeetingNotesMinutes meetingId={MEETING_1} />, 'en');

    // Run R1 and start applying it.
    await act(async () => {
      clickNode(container.querySelector('button'));
      await flushMicrotasks();
    });
    const applyButton = container
      .querySelector('[data-testid="notes-minutes-preview"]')
      ?.querySelector('button');
    await act(async () => {
      clickNode(applyButton);
      await flushMicrotasks();
    });
    expect(mocks.notesMinutesApplyCalls).toHaveLength(1);
    // Primary Run button is disabled while apply is in flight.
    expect(container.querySelector('button')?.hasAttribute('disabled')).toBe(true);

    // Switch M1 -> M2 -> M1 and draft fresh run R2 while R1's apply is still in flight.
    await render(<MeetingNotesMinutes meetingId={MEETING_2} />);
    await render(<MeetingNotesMinutes meetingId={MEETING_1} />);
    await act(async () => {
      clickNode(container.querySelector('button'));
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('Summary run 2');

    // Stale R1 apply resolves now: R2 must NOT be marked applied.
    await act(async () => {
      pendingApply.resolve({ meetingId: MEETING_1, decisions: 1, items: 0, replaced: false, alreadyApplied: false });
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain(en.meetings.notesMinutes.applied);
    const r2ApplyBtn = container
      .querySelector('[data-testid="notes-minutes-preview"]')
      ?.querySelector('button');
    expect(r2ApplyBtn?.hasAttribute('disabled')).toBe(false);
  });

  it('NotesMinutesBody: renders clear & copy buttons with >=44px tap target height', async () => {
    const status: NotesMinutesStatus = { meetingId: MEETING_1, available: true, reason: null, estimate: null };
    const answer: NotesMinutesAnswer = {
      state: 'drafted',
      runId: RUN_1,
      errorCode: null,
      summary: 'Chốt giá',
      decisions: [],
      items: [],
      dropped: 0,
    };
    const { container } = await mountNode(
      <NotesMinutesBody
        meetingId={MEETING_1}
        status={status}
        answer={answer}
        running={false}
        writeError={null}
        applying={false}
        applied={false}
        applyError={null}
        onRun={() => undefined}
        onApply={() => undefined}
        onClear={() => undefined}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="notes-minutes-copy"]')?.className).toContain('min-h-11');
    expect(container.querySelector('[data-testid="notes-minutes-clear"]')?.className).toContain('min-h-11');
  });

  it('MeetingOpenFocus: resets on ask/slug change, drops stale async responses, filters pills, copies AI-off checklist, and dismisses', async () => {
    const first = deferred<OpenFocusAnswer>();
    const second = deferred<OpenFocusAnswer>();
    let callIdx = 0;
    mocks.openFocusPickHandler = () => {
      callIdx += 1;
      return callIdx === 1 ? first.promise : second.promise;
    };

    const { container, render } = await mountNode(<MeetingOpenFocus slug="acme" ask={{ overdueOnly: false }} />, 'en');

    // Start pick under filter A.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="open-focus-run"]'));
      await flushMicrotasks();
    });
    expect(mocks.openFocusPickCalls).toHaveLength(1);

    // Change filter before filter A resolves.
    await render(<MeetingOpenFocus slug="acme" ask={{ overdueOnly: true }} />);

    // Late response from filter A must NOT appear under filter B.
    await act(async () => {
      first.resolve({
        by: 'vy',
        why: null,
        picks: [makePick(PICK_1, { title: 'Stale filter A pick', overdue: false })],
        rows: 1,
        offered: 1,
        more: false,
        dropped: 0,
      });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="open-focus-panel"]')).toBeNull();

    // Run pick under filter B with AI-off rules fallback.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="open-focus-run"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      second.resolve({
        by: 'rules',
        why: 'off',
        picks: [
          makePick(PICK_1, { title: 'Overdue task', overdue: true, assigned: true }),
          makePick(PICK_2, { title: 'Unassigned task', overdue: false, assigned: false }),
          makePick(PICK_3, { title: 'Normal task', overdue: false, assigned: true }),
        ],
        rows: 3,
        offered: 0,
        more: false,
        dropped: 0,
      });
      await flushMicrotasks();
    });

    expect(container.querySelectorAll('[data-testid="open-focus-pick"]')).toHaveLength(3);

    // Filter to Overdue.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="open-focus-filter-overdue"]'));
      await flushMicrotasks();
    });
    expect(container.querySelectorAll('[data-testid="open-focus-pick"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="open-focus-pick"]')?.textContent).toContain('Overdue task');

    // Copy works identically for AI-off rules answer and omits internal IDs.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="open-focus-copy"]'));
      await flushMicrotasks();
    });
    expect(mocks.copiedTexts[0]).toContain(en.meetings.openFocus.byRules);
    expect(mocks.copiedTexts[0]).toContain('Overdue task');
    expect(mocks.copiedTexts[0]).not.toContain(PICK_1);
    expect(container.querySelector('[data-testid="open-focus-copy-status"]')?.textContent).toBe(en.meetings.openFocus.workbench.copied);

    // Dismiss hides panel.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="open-focus-dismiss"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="open-focus-panel"]')).toBeNull();
  });

  it('OpenFocusResult: resets filter when slug changes', async () => {
    const answer: OpenFocusAnswer = {
      by: 'vy',
      why: null,
      picks: [
        makePick(PICK_1, { title: 'Overdue item', overdue: true, assigned: true }),
        makePick(PICK_2, { title: 'Unassigned item', overdue: false, assigned: false }),
      ],
      rows: 2,
      offered: 2,
      more: false,
      dropped: 0,
    };
    const { container, render } = await mountNode(<OpenFocusResult slug="org-a" answer={answer} />, 'en');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="open-focus-filter-unassigned"]'));
      await flushMicrotasks();
    });
    expect(container.querySelectorAll('[data-testid="open-focus-pick"]')).toHaveLength(1);

    await render(<OpenFocusResult slug="org-b" answer={answer} />);
    expect(container.querySelectorAll('[data-testid="open-focus-pick"]')).toHaveLength(2);
  });

  it('MinutesDocxButton: guards per-meeting pending/stale responses, resets failure on meetingId change, and announces status', async () => {
    const clickedDownloads: string[] = [];
    const origUrl = globalThis.URL;
    vi.stubGlobal('URL', {
      createObjectURL: () => 'blob:docx-test',
      revokeObjectURL: () => undefined,
    });

    const m1Download = deferred<MinutesDocx>();
    const m2Download = deferred<MinutesDocx>();
    mocks.docxDownloadHandler = (input) => (input.meetingId === MEETING_1 ? m1Download.promise : m2Download.promise);

    try {
      const { container, render } = await mountNode(<MinutesDocxButton meetingId={MEETING_1} place="Hanoi" />, 'en');
      const doc = globalThis.document as unknown as {
        createElement: (tag: string) => FakeDomNode;
      };
      const baseCreate = doc.createElement;
      doc.createElement = (tag: string) => {
        const el = baseCreate(tag);
        if (tag === 'a') {
          (el as unknown as { click: () => void; remove: () => void; download: string }).click = () => {
            clickedDownloads.push(String((el as unknown as { download?: string }).download ?? ''));
          };
          (el as unknown as { remove: () => void }).remove = () => undefined;
        }
        return el;
      };

      // Start M1 download.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="minutes-docx"]'));
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="minutes-docx"]')?.hasAttribute('disabled')).toBe(true);
      expect(container.querySelector('[data-testid="minutes-docx-status"]')?.textContent).toBe(
        en.meetings.minutes.docxWorkbench.downloading,
      );

      // Switch to M2 while M1 is still downloading: M2 button must NOT be disabled!
      await render(<MinutesDocxButton meetingId={MEETING_2} place="HCMC" />);
      expect(container.querySelector('[data-testid="minutes-docx"]')?.hasAttribute('disabled')).toBe(false);

      // Switching back M1 -> M2 -> M1 while the first M1 download is still in flight must NOT leave a phantom spinner!
      await render(<MinutesDocxButton meetingId={MEETING_1} place="Hanoi" />);
      expect(container.querySelector('[data-testid="minutes-docx"]')?.hasAttribute('disabled')).toBe(false);
      expect(container.querySelector('[data-testid="minutes-docx-status"]')?.textContent).toBe('');

      // Switch back to M2 and resolve the stale M1 download: must NOT save file or announce M1 status.
      await render(<MinutesDocxButton meetingId={MEETING_2} place="HCMC" />);
      await act(async () => {
        m1Download.resolve({
          filename: 'Stale-M1.docx',
          mimeType: MINUTES_DOCX_MIME,
          bytes: 4,
          contentBase64: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString('base64'),
        });
        await flushMicrotasks();
      });
      expect(clickedDownloads).toEqual([]);
      expect(container.querySelector('[data-testid="minutes-docx-status"]')?.textContent).toBe('');

      // Active M2 download saves file and announces filename politely.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="minutes-docx"]'));
        await flushMicrotasks();
      });
      await act(async () => {
        m2Download.resolve({
          filename: 'Minutes-M2.docx',
          mimeType: MINUTES_DOCX_MIME,
          bytes: 4,
          contentBase64: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString('base64'),
        });
        await flushMicrotasks();
      });
      expect(clickedDownloads).toEqual(['Minutes-M2.docx']);
      expect(container.querySelector('[data-testid="minutes-docx-status"]')?.textContent).toContain('Minutes-M2.docx');

      // Malformed base64 in saveDocx surfaces an error message instead of throwing unhandled.
      mocks.docxDownloadHandler = async () => ({
        filename: 'Broken.docx',
        mimeType: MINUTES_DOCX_MIME,
        bytes: 4,
        contentBase64: '!!!invalid-base64!!!',
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="minutes-docx"]'));
        await flushMicrotasks();
      });
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="minutes-docx-status"]')?.textContent).toBe('');

      // Failure on M2 resets when switching back to M1.
      mocks.docxDownloadHandler = async () => {
        throw new Error('Download failed');
      };
      await act(async () => {
        clickNode(container.querySelector('[data-testid="minutes-docx"]'));
        await flushMicrotasks();
      });
      expect(container.textContent).toContain('Download failed');
      await render(<MinutesDocxButton meetingId={MEETING_1} place="Hanoi" />);
      expect(container.textContent).not.toContain('Download failed');
      doc.createElement = baseCreate;
    } finally {
      vi.stubGlobal('URL', origUrl);
    }
  });

  it('TranscriptAttach: aborts extraction and resets state on meetingId change, renders metadata/2-line preview, and clears file', async () => {
    const first = deferred<TranscriptExtractReady>();
    let capturedSignal: AbortSignal | undefined;
    mocks.extractFn.mockImplementationOnce((_file, options) => {
      capturedSignal = options?.signal;
      return first.promise;
    });

    const { container, render } = await mountNode(<TranscriptAttach meetingId={MEETING_1} />, 'en');
    const input = container.querySelector('input[type="file"]')!;
    const pdfFile = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'meeting1.pdf', { type: 'application/pdf' });
    (input as unknown as { files: File[] }).files = [pdfFile];
    await act(async () => {
      input.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(capturedSignal?.aborted).toBe(false);
    expect(container.querySelector('[data-testid="transcript-attach-extracting"]')).not.toBeNull();

    // Switching meetingId aborts in-flight extraction and clears state.
    await render(<TranscriptAttach meetingId={MEETING_2} />);
    expect(capturedSignal?.aborted).toBe(true);
    expect(container.querySelector('[data-testid="transcript-attach-extracting"]')).toBeNull();

    // Late resolution from M1 is ignored.
    await act(async () => {
      first.resolve({
        status: 'ready',
        jobId: RUN_1,
        kind: 'pdf',
        text: 'Stale: M1 line',
        chars: 14,
        lines: 1,
      });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="transcript-attach-preview"]')).toBeNull();

    // Pick a local .txt file on M2: shows metadata + 2-line preview, and Clear resets it.
    const txtFile = new File(['Lan: First line\nMinh: Second line\nAn: Third line'], 'notes_m2.txt', {
      type: 'text/plain',
    });
    const m2Input = container.querySelector('input[type="file"]')!;
    (m2Input as unknown as { files: File[] }).files = [txtFile];
    await act(async () => {
      m2Input.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="transcript-attach-meta"]')?.textContent).toContain('notes_m2.txt');
    const previewLines = container.querySelectorAll('[data-testid="transcript-attach-preview-line"]');
    expect(previewLines).toHaveLength(2);
    expect(previewLines[0]?.textContent).toBe('Lan: First line');
    expect(previewLines[1]?.textContent).toBe('Minh: Second line');

    // Clear file resets picked file, preview, and input value.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="transcript-attach-clear"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="transcript-attach-preview"]')).toBeNull();
    expect(m2Input.value).toBe('');

    // Re-pick and submit: once attach succeeds, Clear file hides along with the preview.
    (m2Input as unknown as { files: File[] }).files = [txtFile];
    await act(async () => {
      m2Input.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="transcript-attach-clear"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="transcript-attach-submit"]'));
      await flushMicrotasks();
    });
    expect(mocks.attachCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="transcript-attach-done"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="transcript-attach-clear"]')).toBeNull();
  });

  it('keeps disjoint workbench i18n sub-objects in exact en/vi parity without forbidden terms or em dashes', () => {
    const pairs: Array<[Record<string, string>, Record<string, string>]> = [
      [en.meetings.notes.workbench, viMessages.meetings.notes.workbench],
      [en.meetings.notesMinutes.workbench, viMessages.meetings.notesMinutes.workbench],
      [en.meetings.openFocus.workbench, viMessages.meetings.openFocus.workbench],
      [en.meetings.minutes.docxWorkbench, viMessages.meetings.minutes.docxWorkbench],
      [en.meetings.transcript.attach.workbench, viMessages.meetings.transcript.attach.workbench],
    ];
    for (const [enObj, viObj] of pairs) {
      expect(Object.keys(viObj).sort()).toEqual(Object.keys(enObj).sort());
      for (const value of [...Object.values(enObj), ...Object.values(viObj)]) {
        expect(value).not.toContain('\u2014');
        expect(value).not.toMatch(/assistant|trợ lý|Crove|ludy-|\{(?:gm|finance|sales|marketing|system)\}/i);
      }
    }
  });
});
