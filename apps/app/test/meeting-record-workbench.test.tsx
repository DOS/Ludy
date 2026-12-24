// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, and accessibility tests for the Live Recording Studio & Scratchpad Workbench (#9719):
// LiveScratchpad quick-tag timestamps, Alt+T shortcut, NOTES_BODY_MAX capacity meter/guard, Copy notes,
// pre-recording countdown pills and start-readiness hint parity, and MeetingLive search/copy (0 extra RPCs).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTES_BODY_MAX, type AgendaEvent, type LiveStatus, type MeetingResults } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  LIVE_ASK_SLASH_COMMANDS,
  LIVE_ASK_SLASH_PROMPTS,
  RECORD_COUNTDOWN_MAX_WINDOW_MS,
  RECORD_STARTING_SOON_WINDOW_MS,
  SCRATCHPAD_QUICK_TAGS,
  countCodePoints,
  extractRunningVyNotes,
  extractScratchpadBookmarks,
  filterLiveTranscriptLines,
  formatLiveTranscriptPlainText,
  formatQuickTagToken,
  formatRecordUpcomingCountdown,
  formatRunningVyNotesPlainText,
  getRecordingStartBlocker,
  insertScratchpadQuickTag,
  matchesLiveLineQuery,
  resolveLiveAskSlashPrompt,
  sanitizeScratchpadForCopy,
} from '../src/lib/meeting-record-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID_A = '00000000-0000-4000-8000-000000009719';
const MEETING_ID_B = '00000000-0000-4000-8000-000000009720';
const AGENDA_NOW = '00000000-0000-4000-8000-000000009721';
const AGENDA_SOON = '00000000-0000-4000-8000-000000009722';
const AGENDA_MINS = '00000000-0000-4000-8000-000000009723';
const AGENDA_FAR = '00000000-0000-4000-8000-000000009724';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  phase: 'idle' as 'idle' | 'starting' | 'recording' | 'paused' | 'uploading',
  meetingId: null as string | null,
  elapsedMs: 65_000,
  agendaEvents: [] as AgendaEvent[],
  consentPolicy: 'standard' as 'standard' | 'strict',
  notesBody: '',
  notesUpdatedAt: null as string | null,
  liveStatusByMeeting: new Map<string, LiveStatus>(),
  rpcCalls: [] as string[],
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    Link: ({ children, to, params: _params, ...rest }: { children?: unknown; to?: string; params?: Record<string, string> }) =>
      h('a', { href: to, ...(rest as object) }, children as never),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings'], aiEnabled: false }),
}));

vi.mock('../src/lib/recording-controller.ts', () => {
  let cachedSnapshot = {
    phase: state.phase,
    error: null as string | null,
    busyId: null as string | null,
    withVideo: false,
    slug: 'acme' as string | null,
    meetingId: state.meetingId,
    stream: null as MediaStream | null,
  };
  return {
    getRecorderSnapshot: () => {
      if (cachedSnapshot.phase !== state.phase || cachedSnapshot.meetingId !== state.meetingId) {
        cachedSnapshot = {
          phase: state.phase,
          error: null,
          busyId: null,
          withVideo: false,
          slug: 'acme',
          meetingId: state.meetingId,
          stream: null,
        };
      }
      return cachedSnapshot;
    },
    subscribeRecorder: () => () => undefined,
    recorderElapsedMs: () => state.elapsedMs,
    isOwnRecording: () => false,
    clearRecorderError: vi.fn(),
    startRecording: vi.fn(),
    pauseOrResume: vi.fn(),
    stop: vi.fn(),
    uploadRecording: vi.fn(),
  };
});

vi.mock('@ludy/meeting-recorder', async (importOriginal) => {
  const original = await importOriginal<typeof import('@ludy/meeting-recorder')>();
  return {
    ...original,
    createIndexedDbChunkStore: () => ({
      put: async () => undefined,
      append: async () => undefined,
      list: async () => [],
      chunks: async () => [],
      remove: async () => undefined,
    }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
              queryFn: async () => {
                state.rpcCalls.push(route);
                if (route === 'meetingPlatform.recordings') return [];
                if (route === 'meetings.consentPolicy.get') return { policy: state.consentPolicy };
                if (route === 'me.get') return { userId: 'u1' };
                if (route === 'org.get') {
                  return { id: 'o1', name: 'Acme', slug: 'acme', role: 'owner', permissions: [], members: [] };
                }
                if (route === 'meetings.agenda.list') {
                  return { enabled: true, events: state.agendaEvents };
                }
                if (route === 'meetings.results.notesGet') {
                  return { meetingId: state.meetingId ?? MEETING_ID_A, body: state.notesBody, updatedAt: state.notesUpdatedAt };
                }
                if (route === 'meetings.series.openItems') {
                  return { inSeries: false, previous: null, items: [] };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            state.rpcCalls.push(route);
            if (route === 'meetings.liveStatus') {
              const id = String(input.meetingId ?? '');
              const found = state.liveStatusByMeeting.get(id);
              if (!found) throw new Error(`Missing liveStatus mock for ${id}`);
              return found;
            }
            if (route === 'meetings.results.notesSave') {
              state.notesBody = String(input.body ?? '');
              state.notesUpdatedAt = '2026-12-18T02:00:00.000Z';
              return { meetingId: String(input.meetingId ?? ''), saved: state.notesBody !== '', updatedAt: state.notesUpdatedAt };
            }
            return {};
          };
        }
        return makeApi([...path, prop]);
      },
    });

  const apiProxy = makeApi([]);
  return {
    orpc: apiProxy,
    queryClient: state.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
    uploadMeetingMedia: vi.fn(),
    assembleLivePieces: vi.fn(),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingRecordPage } = await import('../src/routes/meeting-record.tsx');
const { MeetingLive } = await import('../src/components/meeting-live.tsx');
const { setOrgModules } = await import('../src/lib/org-modules.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setControlValue(node: FakeDomNode, nextValue: string, eventType: 'input' | 'change' = 'input'): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: eventType, bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function tickCheckbox(container: FakeDomNode, id: string): void {
  const root = container.querySelector(`#${id}`);
  if (!root) throw new Error(`Checkbox #${id} not found`);
  const input = root.tagName === 'INPUT' ? root : root.parentNode?.querySelectorAll('input').find((el) => el.type === 'checkbox');
  if (!input) throw new Error(`Checkbox input for #${id} not found`);
  input.checked = true;
  input.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function makeAgendaEvent(over: Partial<AgendaEvent> & { id: string; title: string }): AgendaEvent {
  return {
    startsAt: '2026-12-18T02:00:00.000Z',
    endsAt: '2026-12-18T03:00:00.000Z',
    timeZone: 'Asia/Ho_Chi_Minh',
    joinUrl: 'https://meet.google.com/abc-defg-hij',
    invitees: 2,
    meetingId: null,
    ...over,
  };
}

function makeLiveStatus(over: Partial<LiveStatus> = {}): LiveStatus {
  return {
    meetingId: MEETING_ID_A,
    optedIn: true,
    enabled: true,
    state: 'stopped',
    runId: null,
    errorCode: null,
    lines: [],
    notesUpdatedAt: null,
    assemble: { available: false, reason: 'no_pieces', pieces: 0, missing: [] },
    ...over,
  };
}

function makeMeetingResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_ID_A,
    isRecorder: true,
    draft: {
      id: 'res-1',
      feature: 'meetings.summary',
      stage: 'draft',
      summary: 'Chốt phạm vi triển khai đợt 1.\nKhách xác nhận tiến độ.',
      decisions: ['Dùng gói kế toán năm', 'Ký hợp đồng trong tuần này'],
      tainted: true,
    },
    published: null,
    items: [
      {
        id: 'item-draft-1',
        stage: 'draft',
        status: 'suggested',
        title: 'Gửi hợp đồng mẫu',
        who: 'Chị Lan',
        whoUserId: null,
        when: 'thứ sáu',
        whenDate: '2026-12-19',
        transcriptSeconds: 65,
        flags: [],
        tainted: true,
        taskId: null,
        positions: [],
        clean: false,
        suggestion: null,
      },
      {
        id: 'item-dismissed',
        stage: 'draft',
        status: 'dismissed',
        title: 'Mục đã bỏ qua',
        who: '',
        whoUserId: null,
        when: '',
        whenDate: null,
        transcriptSeconds: null,
        flags: [],
        tainted: true,
        taskId: null,
        positions: [],
        clean: false,
        suggestion: null,
      },
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  };
}

function collectLeafPaths(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof val === 'string') {
      out[path] = val;
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      Object.assign(out, collectLeafPaths(val as Record<string, unknown>, path));
    }
  }
  return out;
}

describe('meeting-record-workbench pure helpers (#9719)', () => {
  it('counts Unicode code points safely and formats VI/EN quick-tag tokens', () => {
    expect(countCodePoints('')).toBe(0);
    expect(countCodePoints('Chốt giá 🎯')).toBe(10);
    expect('Chốt giá 🎯'.length).toBe(11);

    expect(formatQuickTagToken(65_000, null, 'vi')).toBe('[01:05]');
    expect(formatQuickTagToken(65_000, 'important', 'vi')).toBe('[01:05] [Quan trọng]');
    expect(formatQuickTagToken(65_000, 'action', 'vi')).toBe('[01:05] [Việc cần làm]');
    expect(formatQuickTagToken(65_000, 'decision', 'vi')).toBe('[01:05] [Quyết định]');
    expect(formatQuickTagToken(65_000, 'pricing', 'vi')).toBe('[01:05] [Giá/Chốt]');

    expect(formatQuickTagToken(3_725_000, 'important', 'en')).toBe('[1:02:05] [Important]');
    expect(formatQuickTagToken(3_725_000, 'action', 'en')).toBe('[1:02:05] [Action]');
    expect(formatQuickTagToken(3_725_000, 'decision', 'en')).toBe('[1:02:05] [Decision]');
    expect(formatQuickTagToken(-100, 'pricing', 'en')).toBe('[00:00] [Pricing/Deal]');
  });

  it('extracts Moment Bookmarks including legacy [Câu hỏi]/[Question] tags and expands Live Ask slash commands (#12364)', () => {
    const notes = [
      '[00:15] [Quan trọng] Khách cần go-live tuần tới',
      '[01:05] [Giá/Chốt] Chiết khấu 8%',
      '[1:02:05] [Action] Send revised proposal',
      '[03:10] [Câu hỏi] Có cần ký phụ lục không?',
      '[03:20] [Question] Need NDA?',
      'Dòng ghi chú thường không có thẻ',
      '[01:99] [Quan trọng] Mốc giây không hợp lệ',
    ].join('\n');

    const bookmarks = extractScratchpadBookmarks(notes);
    expect(bookmarks).toEqual([
      { time: '00:15', seconds: 15, tag: 'important', tagLabel: 'Quan trọng', text: 'Khách cần go-live tuần tới' },
      { time: '01:05', seconds: 65, tag: 'pricing', tagLabel: 'Giá/Chốt', text: 'Chiết khấu 8%' },
      { time: '1:02:05', seconds: 3725, tag: 'action', tagLabel: 'Action', text: 'Send revised proposal' },
      { time: '03:10', seconds: 190, tag: 'legacy', tagLabel: 'Câu hỏi', text: 'Có cần ký phụ lục không?' },
      { time: '03:20', seconds: 200, tag: 'legacy', tagLabel: 'Question', text: 'Need NDA?' },
    ]);

    expect(LIVE_ASK_SLASH_COMMANDS).toEqual(['/nhacviec', '/camket', '/phanhoi', '/tomtat']);
    expect(LIVE_ASK_SLASH_PROMPTS).toHaveLength(4);
    expect(resolveLiveAskSlashPrompt('/tomtat', 'vi')).toBe(LIVE_ASK_SLASH_PROMPTS[3]!.question.vi);
    expect(resolveLiveAskSlashPrompt('/CAMKET gói năm', 'en')).toBe(`${LIVE_ASK_SLASH_PROMPTS[1]!.question.en} gói năm`);
    expect(resolveLiveAskSlashPrompt('/unknown test', 'vi')).toBe('/unknown test');
    expect(resolveLiveAskSlashPrompt('Câu hỏi thường', 'vi')).toBe('Câu hỏi thường');
  });

  it('inserts quick-tag timestamps cleanly and strictly enforces NOTES_BODY_MAX without truncation', () => {
    expect(
      insertScratchpadQuickTag('', { elapsedMs: 65_000, tag: 'decision', locale: 'vi', selectionStart: 0, selectionEnd: 0 }),
    ).toEqual({
      ok: true,
      value: '[01:05] [Quyết định] ',
      cursor: 21,
    });

    // Mid-line insertion puts tagged entry onto a fresh line cleanly.
    expect(
      insertScratchpadQuickTag('Khách đồng ý', {
        elapsedMs: 65_000,
        tag: 'action',
        locale: 'vi',
        selectionStart: 12,
        selectionEnd: 12,
      }),
    ).toEqual({
      ok: true,
      value: 'Khách đồng ý\n[01:05] [Việc cần làm] ',
      cursor: 36,
    });

    // Already at start of a new line -> does not add a redundant blank line.
    expect(
      insertScratchpadQuickTag('Dòng 1\n', {
        elapsedMs: 120_000,
        tag: 'pricing',
        locale: 'en',
        selectionStart: 7,
        selectionEnd: 7,
      }),
    ).toEqual({
      ok: true,
      value: 'Dòng 1\n[02:00] [Pricing/Deal] ',
      cursor: 30,
    });

    // Plain timestamp (tag: null) keeps inline space behavior.
    expect(
      insertScratchpadQuickTag('Ý chính', {
        elapsedMs: 15_000,
        tag: null,
        locale: 'vi',
        selectionStart: 7,
        selectionEnd: 7,
      }),
    ).toEqual({
      ok: true,
      value: 'Ý chính [00:15] ',
      cursor: 16,
    });

    // Exact code-point boundary passes; 1 code point over fails with too_long (surrogate-pair safe).
    const token = '[01:05] [Decision] ';
    const exactPrefix = '🎯'.repeat(NOTES_BODY_MAX - countCodePoints(token) - 1);
    const fits = insertScratchpadQuickTag(exactPrefix, {
      elapsedMs: 65_000,
      tag: 'decision',
      locale: 'en',
      selectionStart: exactPrefix.length,
      selectionEnd: exactPrefix.length,
      maxCodePoints: NOTES_BODY_MAX,
    });
    expect(fits.ok).toBe(true);
    if (fits.ok) expect(countCodePoints(fits.value)).toBe(NOTES_BODY_MAX);

    const tooLongPrefix = '🎯'.repeat(NOTES_BODY_MAX - countCodePoints(token));
    const blocked = insertScratchpadQuickTag(tooLongPrefix, {
      elapsedMs: 65_000,
      tag: 'decision',
      locale: 'en',
      selectionStart: tooLongPrefix.length,
      selectionEnd: tooLongPrefix.length,
      maxCodePoints: NOTES_BODY_MAX,
    });
    expect(blocked).toEqual({ ok: false, reason: 'too_long' });
  });

  it('computes exact pre-recording countdown boundaries with injectable nowMs', () => {
    const start = '2026-12-18T03:00:00.000Z';
    const end = '2026-12-18T04:00:00.000Z';
    const startMs = Date.parse(start);
    const endMs = Date.parse(end);

    expect(formatRecordUpcomingCountdown(start, end, startMs - RECORD_COUNTDOWN_MAX_WINDOW_MS - 1)).toBeNull();
    expect(formatRecordUpcomingCountdown(start, end, startMs - RECORD_COUNTDOWN_MAX_WINDOW_MS)).toEqual({
      kind: 'in_minutes',
      minutes: 60,
    });
    expect(formatRecordUpcomingCountdown(start, end, startMs - RECORD_STARTING_SOON_WINDOW_MS - 1)).toEqual({
      kind: 'in_minutes',
      minutes: 6,
    });
    expect(formatRecordUpcomingCountdown(start, end, startMs - RECORD_STARTING_SOON_WINDOW_MS)).toBe('starting_soon');
    expect(formatRecordUpcomingCountdown(start, end, startMs - 1)).toBe('starting_soon');
    expect(formatRecordUpcomingCountdown(start, end, startMs)).toBe('in_progress');
    expect(formatRecordUpcomingCountdown(start, end, endMs - 1)).toBe('in_progress');
    expect(formatRecordUpcomingCountdown(start, end, endMs)).toBeNull();
    expect(formatRecordUpcomingCountdown(end, start, startMs)).toBeNull();
    expect(formatRecordUpcomingCountdown('bad', end, startMs)).toBeNull();
    expect(formatRecordUpcomingCountdown(start, end, Number.NaN)).toBeNull();
  });

  it('matches start-readiness blocker with exact live and upload button disabled conditions for standard and strict orgs (#9908)', () => {
    const base = {
      mode: 'live' as const,
      title: 'Họp giao ban',
      consentPolicy: 'standard' as const,
      consentMethod: '',
      consentAgreed: false,
      unsupported: false,
      hasUploadAudioFile: false,
      uploadingFile: false,
      phase: 'idle',
    };

    // Standard org: 1-click ready as soon as title (and upload file in upload mode) is present.
    expect(getRecordingStartBlocker(base)).toBeNull();
    expect(getRecordingStartBlocker({ ...base, phase: 'recording' })).toBe('busy');
    expect(getRecordingStartBlocker({ ...base, unsupported: true })).toBe('unsupported');
    expect(getRecordingStartBlocker({ ...base, title: '   ' })).toBe('title');

    const uploadBase = { ...base, mode: 'upload' as const, unsupported: true, hasUploadAudioFile: true };
    expect(getRecordingStartBlocker(uploadBase)).toBeNull();
    expect(getRecordingStartBlocker({ ...uploadBase, uploadingFile: true })).toBe('busy');
    expect(getRecordingStartBlocker({ ...uploadBase, hasUploadAudioFile: false })).toBe('uploadFile');
    expect(getRecordingStartBlocker({ ...uploadBase, title: '', hasUploadAudioFile: false })).toBe('title');

    // Strict org: requires written consent method (not blank or told_at_start) and explicit checkbox confirmation.
    const strictBase = { ...base, consentPolicy: 'strict' as const, consentMethod: 'in_invite', consentAgreed: true };
    expect(getRecordingStartBlocker(strictBase)).toBeNull();
    expect(getRecordingStartBlocker({ ...strictBase, consentMethod: '' })).toBe('consentMethod');
    expect(getRecordingStartBlocker({ ...strictBase, consentMethod: 'told_at_start' })).toBe('consentMethod');
    expect(getRecordingStartBlocker({ ...strictBase, consentAgreed: false })).toBe('consentAgreed');

    const strictUploadBase = { ...uploadBase, consentPolicy: 'strict' as const, consentMethod: 'in_invite', consentAgreed: true };
    expect(getRecordingStartBlocker(strictUploadBase)).toBeNull();
    expect(getRecordingStartBlocker({ ...strictUploadBase, consentMethod: '' })).toBe('consentMethod');
    expect(getRecordingStartBlocker({ ...strictUploadBase, consentMethod: 'told_at_start' })).toBe('consentMethod');
    expect(getRecordingStartBlocker({ ...strictUploadBase, consentAgreed: false })).toBe('consentAgreed');
  });

  it('filters live transcript lines diacritic-insensitively and formats sanitized plain-text copies', () => {
    const lines = [
      { id: '1', seq: 0, startSeconds: 5, endSeconds: 12, text: 'Chốt báo giá\u202E gói kế toán' },
      { id: '2', seq: 1, startSeconds: 65, endSeconds: 72, text: 'Đồng bộ lịch với khách Á Châu' },
      { id: '3', seq: 2, startSeconds: 3725, endSeconds: 3735, text: '   ' },
    ];

    const unfiltered = filterLiveTranscriptLines(lines, '');
    expect(unfiltered).toEqual(lines);
    expect(unfiltered).not.toBe(lines);
    expect(matchesLiveLineQuery(lines[0]!, 'bao gia')).toBe(true);
    expect(matchesLiveLineQuery(lines[1]!, 'dong bo a chau')).toBe(true);
    expect(filterLiveTranscriptLines(lines, 'dong bo').map((l) => l.id)).toEqual(['2']);
    expect(filterLiveTranscriptLines(lines, 'khong khop')).toEqual([]);

    const transcriptText = formatLiveTranscriptPlainText(lines);
    expect(transcriptText).toBe('[0:05] Chốt báo giá gói kế toán\n[1:05] Đồng bộ lịch với khách Á Châu');
    expect(transcriptText).not.toContain('\u202E');

    expect(sanitizeScratchpadForCopy('Dòng 1\r\nDòng\t\u200B2\u202E')).toBe('Dòng 1\nDòng 2');

    const results = makeMeetingResults();
    const extracted = extractRunningVyNotes(results);
    expect(extracted).not.toBeNull();
    const viNotes = formatRunningVyNotesPlainText(extracted, 'vi');
    expect(viNotes).toContain('Ghi chú trực tiếp của Vy (bản nháp)');
    expect(viNotes).toContain('Chốt phạm vi triển khai đợt 1.');
    expect(viNotes).toContain('- Dùng gói kế toán năm');
    expect(viNotes).toContain('- [ ] Gửi hợp đồng mẫu (Chị Lan | Hạn: 19/12/2026)');
    expect(viNotes).not.toContain('Mục đã bỏ qua');
    expect(viNotes).not.toContain('—');

    const enNotes = formatRunningVyNotesPlainText(extracted, 'en');
    expect(enNotes).toContain('Vy live notes (draft)');
    expect(enNotes).toContain('- [ ] Gửi hợp đồng mẫu (Chị Lan | Due: 2026-12-19)');
    expect(enNotes).not.toContain('—');

    expect(extractRunningVyNotes(makeMeetingResults({ draft: null, items: [] }))).toBeNull();
    expect(formatRunningVyNotesPlainText(null, 'vi')).toBe('');
  });
});

describe('MeetingRecordPage & MeetingLive workbench DOM and accessibility flows (#9719)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.queryClient.clear();
    state.rpcCalls.length = 0;
    state.agendaEvents = [];
    state.consentPolicy = 'standard';
    state.notesBody = '';
    state.notesUpdatedAt = null;
    state.liveStatusByMeeting.clear();
    state.phase = 'idle';
    state.meetingId = null;
    state.elapsedMs = 65_000;
  });

  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
    setActiveLocale('vi');
    setOrgModules(['kernel', 'meetings']);
    vi.stubGlobal('MediaRecorder', class { static isTypeSupported = () => true; });
    vi.stubGlobal('indexedDB', {});
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
    setActiveLocale('vi');
    setOrgModules(null);
    vi.unstubAllGlobals();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function mockNavigator(clipboardImpl?: (text: string) => Promise<void>): string[] {
    const written: string[] = [];
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: '',
        platform: '',
        maxTouchPoints: 0,
        mediaDevices: { getUserMedia: vi.fn() },
        clipboard: {
          writeText: vi.fn(async (text: string) => {
            if (clipboardImpl) await clipboardImpl(text);
            written.push(text);
          }),
        },
      },
      configurable: true,
      writable: true,
    });
    return written;
  }

  async function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const wrap = (el: ReactNode, loc: 'vi' | 'en') => (
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale={loc} timeZone="Asia/Ho_Chi_Minh" messages={catalog(loc)}>
          {el}
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(wrap(node, locale));
    });
    return {
      container,
      rerender: async (next: ReactNode, nextLocale: 'vi' | 'en' = locale) => {
        setActiveLocale(nextLocale);
        await act(async () => {
          root.render(wrap(next, nextLocale));
        });
      },
    };
  }

  it('LiveScratchpad supports quick-tag timestamps, Alt+T shortcut, capacity meter, limit guard, Copy notes, and unmount cleanup', async () => {
    let releaseSlowCopy: (() => void) | null = null;
    const written = mockNavigator(async (text) => {
      if (text.includes('chờ')) {
        await new Promise<void>((resolve) => {
          releaseSlowCopy = resolve;
        });
      }
    });
    state.phase = 'recording';
    state.meetingId = MEETING_ID_A;
    state.elapsedMs = 65_000;

    const { container } = await mount(<MeetingRecordPage />, 'vi');

    const group = container.querySelector('[data-testid="scratchpad-quick-tags"]');
    expect(group?.getAttribute('role')).toBe('group');
    for (const tag of SCRATCHPAD_QUICK_TAGS) {
      const btn = container.querySelector(`[data-testid="scratchpad-tag-${tag}"]`);
      expect(btn).not.toBeNull();
      expect(btn!.className).toContain('min-h-11');
      expect(btn!.getAttribute('aria-label')?.toLowerCase()).toContain(
        viMessages.meetings.record.scratchpad.tags[tag].toLowerCase(),
      );
    }

    const area = container.querySelector('[data-testid="scratchpad-textarea"]')!;
    const capacity = container.querySelector('[data-testid="scratchpad-capacity"]')!;
    expect(area.getAttribute('aria-describedby')).toBe(capacity.getAttribute('id'));
    expect(area.getAttribute('aria-keyshortcuts')).toBe('Alt+T');
    expect(capacity.textContent).toBe(`0 / ${NOTES_BODY_MAX} ký tự`);

    const copyBtn = container.querySelector('[data-testid="scratchpad-copy"]')!;
    expect(copyBtn.disabled).toBe(true);
    expect(copyBtn.className).toContain('min-h-11');

    // Quick-tag button inserts timestamped tag cleanly and updates capacity meter and bookmark count badge.
    expect(container.querySelector('[data-testid="scratchpad-bookmark-count"]')).toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="scratchpad-tag-decision"]'));
    });
    expect(area.value).toBe('[01:05] [Quyết định] ');
    expect(container.querySelector('[data-testid="scratchpad-bookmark-count"]')?.textContent).toBe('1 mốc đánh dấu');
    expect(capacity.textContent).toBe(`${countCodePoints('[01:05] [Quyết định] ')} / ${NOTES_BODY_MAX} ký tự`);
    expect(copyBtn.disabled).toBe(false);

    // Alt+T shortcut inserts plain [mm:ss] timestamp; ignored while IME is composing.
    Object.assign(area, { selectionStart: area.value.length, selectionEnd: area.value.length, setSelectionRange: vi.fn() });
    await act(async () => {
      area.dispatchEvent({ type: 'keydown', key: 't', code: 'KeyT', altKey: true, isComposing: true, bubbles: true, cancelable: true });
    });
    expect(area.value).toBe('[01:05] [Quyết định] ');

    await act(async () => {
      area.dispatchEvent({ type: 'keydown', key: 't', code: 'KeyT', altKey: true, bubbles: true, cancelable: true });
    });
    expect(area.value).toBe('[01:05] [Quyết định] [01:05] ');

    // Copy notes copies sanitized plain text and announces via polite live region.
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(written).toEqual(['[01:05] [Quyết định] [01:05]']);
    const copyStatus = container.querySelector('[data-testid="scratchpad-copy-status"]')!;
    expect(copyStatus.getAttribute('role')).toBe('status');
    expect(copyStatus.getAttribute('aria-live')).toBe('polite');
    expect(copyStatus.textContent).toBe(viMessages.meetings.record.scratchpad.copiedStatus);

    // Guard NOTES_BODY_MAX without truncating.
    const nearMax = 'a'.repeat(NOTES_BODY_MAX - 5);
    await act(async () => {
      setControlValue(area, nearMax, 'input');
    });
    Object.assign(area, { selectionStart: nearMax.length, selectionEnd: nearMax.length });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="scratchpad-tag-action"]'));
    });
    expect(area.value).toBe(nearMax);
    expect(container.textContent).toContain(String(NOTES_BODY_MAX));

    // Unmounting while a slow clipboard promise is pending cleans up cleanly without errors.
    await act(async () => {
      setControlValue(area, 'Ghi chú đang chờ', 'input');
    });
    await act(async () => {
      clickNode(copyBtn);
      await Promise.resolve();
    });
    await domHarness.teardownScopedDom();
    expect(releaseSlowCopy).not.toBeNull();
    releaseSlowCopy!();
    await flushMicrotasks();
  });

  it('pre-recording form shows deterministic countdown pills and start-readiness hint matching button disabled state', async () => {
    mockNavigator();
    const nowMs = Date.parse('2026-12-18T02:00:00.000Z');
    state.agendaEvents = [
      makeAgendaEvent({
        id: AGENDA_NOW,
        title: 'Họp đang chạy',
        startsAt: '2026-12-18T01:45:00.000Z',
        endsAt: '2026-12-18T02:30:00.000Z',
      }),
      makeAgendaEvent({
        id: AGENDA_SOON,
        title: 'Họp sắp vào',
        startsAt: '2026-12-18T02:04:00.000Z',
        endsAt: '2026-12-18T02:45:00.000Z',
      }),
      makeAgendaEvent({
        id: AGENDA_MINS,
        title: 'Họp 20 phút nữa',
        startsAt: '2026-12-18T02:20:00.000Z',
        endsAt: '2026-12-18T03:00:00.000Z',
      }),
      makeAgendaEvent({
        id: AGENDA_FAR,
        title: 'Họp chiều muộn',
        startsAt: '2026-12-18T05:00:00.000Z',
        endsAt: '2026-12-18T06:00:00.000Z',
      }),
    ];

    const { container } = await mount(<MeetingRecordPage nowMs={nowMs} />, 'vi');
    await waitUntil(
      () => container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_NOW}"]`) !== null,
      'upcoming chips loaded',
    );

    expect(container.querySelector(`[data-testid="record-agenda-countdown-${AGENDA_NOW}"]`)?.textContent).toBe(
      viMessages.meetings.record.countdown.inProgress,
    );
    expect(container.querySelector(`[data-testid="record-agenda-countdown-${AGENDA_SOON}"]`)?.textContent).toBe(
      viMessages.meetings.record.countdown.startingSoon,
    );
    expect(container.querySelector(`[data-testid="record-agenda-countdown-${AGENDA_MINS}"]`)?.textContent).toBe(
      'Còn 20 phút',
    );
    expect(container.querySelector(`[data-testid="record-agenda-countdown-${AGENDA_FAR}"]`)).toBeNull();

    // Readiness hint stays in strict 1:1 parity with disabled Start button across every step.
    const startBtn = () =>
      container.querySelectorAll('button').find((b) => b.textContent.trim() === viMessages.meetings.record.start)!;
    const hint = () => container.querySelector('[data-testid="record-readiness-hint"]')!;

    expect(hint().getAttribute('role')).toBe('status');
    expect(hint().getAttribute('aria-live')).toBe('polite');
    expect(startBtn().disabled).toBe(true);
    expect(startBtn().getAttribute('aria-describedby')).toContain('record-readiness-hint');
    expect(hint().textContent).toBe(viMessages.meetings.record.readiness.title);
    // Invisible-only title keeps Start disabled and preserves the title readiness hint (#10799).
    const titleInput = container.querySelector('#record-title')!;
    await act(async () => {
      setControlValue(titleInput, '\u200B\u202E\u3164', 'input');
    });
    expect(startBtn().disabled).toBe(true);
    expect(hint().textContent).toBe(viMessages.meetings.record.readiness.title);
    // Default standard policy hides the consent box for 1-click recording (#9908).
    expect(container.querySelector('#record-consent-method')).toBeNull();
    expect(container.querySelector('#record-consent-agreed')).toBeNull();

    // Step 1: pick event -> title filled, immediately ready for 1-click Start.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_NOW}"]`));
    });
    expect(startBtn().disabled).toBe(false);
    expect(hint().textContent).toBe('');
    expect(startBtn().getAttribute('aria-describedby')).toBe('record-hint');

    // Step 2: switch to Upload mode -> file missing is the sole blocker.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-mode-upload"]'));
    });
    const uploadBtn = container.querySelector('[data-testid="record-upload-submit"]')!;
    expect(uploadBtn.disabled).toBe(true);
    expect(uploadBtn.getAttribute('aria-describedby')).toContain('record-readiness-hint');
    expect(hint().textContent).toBe(viMessages.meetings.record.readiness.uploadFile);

    // Attach audio file -> upload button enabled and hint cleared.
    const fileInput = container.querySelector('[data-testid="record-upload-audio"]')!;
    (fileInput as unknown as { files: File[] }).files = [new File(['audio'], 'call.m4a', { type: 'audio/mp4' })];
    await act(async () => {
      fileInput.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    expect(uploadBtn.disabled).toBe(false);
    expect(hint().textContent).toBe('');
    expect(uploadBtn.getAttribute('aria-describedby')).toBe('record-upload-hint');
    expect(state.rpcCalls.some((r) => r.startsWith('ai.'))).toBe(false);
  });

  it('MeetingRecordPage shows the mandatory written-consent box and readiness sequence under strict policy (#9908)', async () => {
    mockNavigator();
    state.consentPolicy = 'strict';
    state.agendaEvents = [
      makeAgendaEvent({
        id: AGENDA_NOW,
        title: 'Họp nghiêm ngặt',
        startsAt: '2026-12-18T02:00:00.000Z',
        endsAt: '2026-12-18T02:45:00.000Z',
      }),
    ];

    const { container } = await mount(<MeetingRecordPage nowMs={Date.parse('2026-12-18T02:10:00.000Z')} />, 'vi');
    await waitUntil(() => container.querySelector('#record-consent-method') !== null, 'strict consent box rendered');
    await waitUntil(
      () => container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_NOW}"]`) !== null,
      'upcoming chip loaded',
    );

    const startBtn = () =>
      container.querySelectorAll('button').find((b) => b.textContent.trim() === viMessages.meetings.record.start)!;
    const hint = () => container.querySelector('[data-testid="record-readiness-hint"]')!;

    expect(container.querySelector('[data-testid="consent-strict-note"]')).not.toBeNull();
    const strictOptions = container
      .querySelector('#record-consent-method')!
      .querySelectorAll('option')
      .map((o) => o.value);
    expect(strictOptions).toEqual(['', 'in_invite', 'in_writing', 'in_call_chat']);
    expect(startBtn().disabled).toBe(true);
    expect(hint().textContent).toBe(viMessages.meetings.record.readiness.title);

    // Step 1: pick event -> title filled, next blocker is consentMethod.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_NOW}"]`));
    });
    expect(startBtn().disabled).toBe(true);
    expect(hint().textContent).toBe(viMessages.meetings.record.readiness.consentMethod);

    // Step 2: select written consent method -> next blocker is consentAgreed.
    await act(async () => {
      setSelectValue(container.querySelector('#record-consent-method')!, 'in_invite');
    });
    expect(startBtn().disabled).toBe(true);
    expect(hint().textContent).toBe(viMessages.meetings.record.readiness.consentAgreed);

    // Step 3: tick consent checkbox -> ready.
    await act(async () => {
      tickCheckbox(container, 'record-consent-agreed');
    });
    expect(startBtn().disabled).toBe(false);
    expect(hint().textContent).toBe('');
  });

  it('MeetingLive filters transcript diacritic-insensitively and copies live lines and cached running Vy notes with 0 extra RPCs', async () => {
    let releaseSlowCopy: (() => void) | null = null;
    const written = mockNavigator(async (text) => {
      if (text.includes('Chậm')) {
        await new Promise<void>((resolve) => {
          releaseSlowCopy = resolve;
        });
      }
    });

    const statusA = makeLiveStatus({
      meetingId: MEETING_ID_A,
      notesUpdatedAt: '2026-12-18T02:05:00.000Z',
      lines: [
        { id: 'l1', seq: 0, startSeconds: 10, endSeconds: 20, text: 'Báo giá gói kế toán quý 1' },
        { id: 'l2', seq: 1, startSeconds: 75, endSeconds: 85, text: 'Đồng bộ lịch với khách Á Châu' },
        { id: 'l3', seq: 2, startSeconds: 130, endSeconds: 140, text: 'Chậm nhưng chắc chắn' },
      ],
    });
    const statusB = makeLiveStatus({
      meetingId: MEETING_ID_B,
      lines: [{ id: 'b1', seq: 0, startSeconds: 5, endSeconds: 15, text: 'Cuộc họp B' }],
    });
    state.liveStatusByMeeting.set(MEETING_ID_A, statusA);
    state.liveStatusByMeeting.set(MEETING_ID_B, statusB);

    // Seed caches as MeetingDetailPage already does -> zero extra RPC calls for search or copy.
    state.queryClient.setQueryData(['meetings', 'liveStatus', { meetingId: MEETING_ID_A }], statusA);
    state.queryClient.setQueryData(['meetings', 'results', 'get', { meetingId: MEETING_ID_A }], makeMeetingResults());
    state.queryClient.setQueryData(['meetings', 'liveStatus', { meetingId: MEETING_ID_B }], statusB);

    const { container, rerender } = await mount(
      <MeetingLive meetingId={MEETING_ID_A} liveNotes={true} isRecorder={true} />,
      'vi',
    );

    const searchInput = container.querySelector('[data-testid="live-search-input"]')!;
    const copyTranscriptBtn = container.querySelector('[data-testid="live-copy-transcript"]')!;
    const copyNotesBtn = container.querySelector('[data-testid="live-copy-notes"]')!;
    expect(searchInput.className).toContain('max-md:min-h-11');
    expect(copyTranscriptBtn.className).toContain('max-md:min-h-11');
    expect(copyNotesBtn.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="live-copy-actions"]')?.getAttribute('role')).toBe('group');

    // Filter with diacritic-free Vietnamese query.
    await act(async () => {
      setControlValue(searchInput, 'bao gia', 'input');
    });
    expect(container.querySelectorAll('[data-testid="live-line"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="live-search-count"]')?.textContent).toBe('1 / 3 dòng');

    // Copy live transcript copies the filtered line cleanly.
    await act(async () => {
      clickNode(copyTranscriptBtn);
      await flushMicrotasks();
    });
    expect(written).toEqual(['[0:10] Báo giá gói kế toán quý 1']);
    expect(container.querySelector('[data-testid="live-copy-status"]')?.getAttribute('aria-live')).toBe('polite');
    expect(container.querySelector('[data-testid="live-copy-status"]')?.textContent).toBe(
      viMessages.meetings.live.copy.transcriptCopied,
    );

    // Copy running Vy notes copies cached draft summary/decisions/items.
    await act(async () => {
      clickNode(copyNotesBtn);
      await flushMicrotasks();
    });
    expect(written).toHaveLength(2);
    expect(written[1]).toContain('Ghi chú trực tiếp của Vy (bản nháp)');
    expect(written[1]).toContain('Dùng gói kế toán năm');
    expect(written[1]).toContain('Gửi hợp đồng mẫu');
    expect(container.querySelector('[data-testid="live-copy-status"]')?.textContent).toBe(
      'Đã sao chép ghi chú trực tiếp của Vy.',
    );

    // Clear search via button and Escape (skipping IME composition).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-search-clear"]'));
    });
    expect(container.querySelectorAll('[data-testid="live-line"]')).toHaveLength(3);

    await act(async () => {
      setControlValue(searchInput, 'khong ton tai', 'input');
    });
    expect(container.querySelector('[data-testid="live-search-empty"]')?.textContent).toBe(
      viMessages.meetings.live.search.noMatches,
    );
    expect(copyTranscriptBtn.disabled).toBe(true);

    await act(async () => {
      searchInput.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true, bubbles: true, cancelable: true });
    });
    expect(searchInput.value).toBe('khong ton tai');

    await act(async () => {
      searchInput.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(searchInput.value).toBe('');
    expect(container.querySelectorAll('[data-testid="live-line"]')).toHaveLength(3);

    // Start slow copy on meeting A then switch to meeting B (manual draft cached but notesUpdatedAt is null):
    // stale copy is ignored and Copy Vy notes button stays hidden so manual drafts are never mislabeled.
    state.queryClient.setQueryData(
      ['meetings', 'results', 'get', { meetingId: MEETING_ID_B }],
      makeMeetingResults({
        meetingId: MEETING_ID_B,
        draft: {
          id: 'res-manual',
          feature: 'manual',
          stage: 'draft',
          summary: 'Ghi chú thủ công của người ghi',
          decisions: [],
          tainted: false,
        },
        items: [],
      }),
    );
    await act(async () => {
      clickNode(copyTranscriptBtn);
      await Promise.resolve();
    });
    await rerender(<MeetingLive meetingId={MEETING_ID_B} liveNotes={true} isRecorder={true} />, 'vi');
    expect(container.querySelector('[data-testid="live-copy-notes"]')).toBeNull();
    expect(releaseSlowCopy).not.toBeNull();
    releaseSlowCopy!();
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="live-copy-status"]')?.textContent).toBe('');

    // Zero extra RPC calls throughout search, copy, and switching cached meetings.
    expect(state.rpcCalls).toEqual([]);
  });

  it('maintains deep VI/EN i18n parity, WCAG 2.5.3 Label-in-Name, and zero em dashes', () => {
    const sections = [
      ['countdown', viMessages.meetings.record.countdown, en.meetings.record.countdown],
      ['readiness', viMessages.meetings.record.readiness, en.meetings.record.readiness],
      ['scratchpad', viMessages.meetings.record.scratchpad, en.meetings.record.scratchpad],
      ['liveAsk', viMessages.meetings.liveAsk, en.meetings.liveAsk],
      ['live.search', viMessages.meetings.live.search, en.meetings.live.search],
      ['live.copy', viMessages.meetings.live.copy, en.meetings.live.copy],
    ] as const;

    for (const [name, viObj, enObj] of sections) {
      const viLeaves = collectLeafPaths(viObj as unknown as Record<string, unknown>);
      const enLeaves = collectLeafPaths(enObj as unknown as Record<string, unknown>);
      expect(Object.keys(viLeaves).sort(), `key parity for ${name}`).toEqual(Object.keys(enLeaves).sort());
      for (const [key, value] of Object.entries(viLeaves)) {
        expect(value.trim(), `non-empty vi ${name}.${key}`).not.toBe('');
        expect(value, `no em dash in vi ${name}.${key}`).not.toContain('—');
      }
      for (const [key, value] of Object.entries(enLeaves)) {
        expect(value.trim(), `non-empty en ${name}.${key}`).not.toBe('');
        expect(value, `no em dash in en ${name}.${key}`).not.toContain('—');
      }
    }

    // WCAG 2.5.3 Label-in-Name for clear search button.
    expect(viMessages.meetings.live.search.clearAria.toLowerCase()).toContain(
      viMessages.meetings.live.search.clear.toLowerCase(),
    );
    expect(en.meetings.live.search.clearAria.toLowerCase()).toContain(
      en.meetings.live.search.clear.toLowerCase(),
    );
  });
});
