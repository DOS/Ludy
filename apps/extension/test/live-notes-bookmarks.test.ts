// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Chrome Extension live quick notes and [mm:ss] timestamp bookmarks during active recording (#8827):
// api.appendMeetingNote, chrome.storage.session helper, active-recording popup DOM UI (bookmark + Enter quick note + stop cleanup), and bilingual strings.
import { describe, expect, it, vi } from 'vitest';
import { createClient } from '../src/api.ts';
import {
  CANONICAL_LIVE_MOMENT_TAGS,
  LIVE_NOTE_ELAPSED_MAX,
  LIVE_NOTE_QUICK_TAGS,
  LIVE_NOTE_TEXT_MAX,
  LIVE_NOTES_SESSION_KEY,
  LIVE_NOTES_SESSION_MAX,
  appendSessionLiveNote,
  applyLiveNoteQuickTagPrefix,
  cleanQuickNoteText,
  clearSessionLiveNotes,
  detectLiveNoteQuickTagId,
  formatElapsedStamp,
  formatMomentBookmarkPayload,
  formatSessionLiveNotesForCopy,
  loadSessionLiveNotes,
  momentTagLabel,
  readSessionLiveNotes,
  resolveMomentShortcutTag,
  type LiveNoteQuickTagId,
  type LiveNoteQuickTagLang,
  type LiveNoteSessionEntry,
  type SessionStorageLike,
} from '../src/live-notes-session.ts';
import { RECORDING_KEY } from '../src/messages.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';

const MEETING_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_MEETING_ID = '22222222-2222-4222-8222-222222222222';

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeSessionArea(data: Record<string, unknown> = {}): SessionStorageLike & { data: Record<string, unknown> } {
  return {
    data,
    async get(key: string) {
      return key in data ? { [key]: data[key] } : {};
    },
    async set(items: Record<string, unknown>) {
      Object.assign(data, items);
    },
    async remove(key: string) {
      delete data[key];
    },
  };
}

describe('extension appendMeetingNote API (#8827)', () => {
  it('posts to /api/rpc/meetings/notesAppend with bearer auth, retries on 503/429, and omits text for bookmarks', async () => {
    const calls: Array<{ url: string; body: unknown; auth: string | null }> = [];
    let attempt = 0;
    const client = createClient('https://api.ludy.vn', 'crx_tok', async (url, init) => {
      attempt += 1;
      const headers = new Headers(init?.headers);
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null, auth: headers.get('authorization') });
      if (attempt === 1) {
        return jsonResponse(503, { code: 'UNAVAILABLE', message: 'Busy' });
      }
      return jsonResponse(200, { json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-14T16:40:00.000Z' } });
    });

    vi.useFakeTimers();
    try {
      const promise = client.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 65 });
      await vi.advanceTimersByTimeAsync(1_500);
      const res = await promise;
      expect(res).toEqual({ meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-14T16:40:00.000Z' });
    } finally {
      vi.useRealTimers();
    }

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      url: 'https://api.ludy.vn/api/rpc/meetings/notesAppend',
      body: { json: { meetingId: MEETING_ID, elapsedSeconds: 65 } },
      auth: 'Bearer crx_tok',
    });

    await client.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 120, text: 'Chốt giá 15tr' });
    expect(calls[2]?.body).toEqual({ json: { meetingId: MEETING_ID, elapsedSeconds: 120, text: 'Chốt giá 15tr' } });
  });

  it('rejects malformed or error responses cleanly', async () => {
    const badClient = createClient('https://api.ludy.vn', 'crx_tok', async () =>
      jsonResponse(200, { json: { meetingId: MEETING_ID, saved: false } }),
    );
    await expect(badClient.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 10 })).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
      status: 502,
    });

    const endedClient = createClient('https://api.ludy.vn', 'crx_tok', async () =>
      jsonResponse(409, { json: { code: 'MEETING_CAPTURE_ENDED', message: 'Ended' } }),
    );
    await expect(endedClient.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 10 })).rejects.toMatchObject({
      code: 'MEETING_CAPTURE_ENDED',
      status: 409,
    });
  });
});

describe('session-only live notes storage helper (#8827)', () => {
  it('formats timestamps, cleans control characters, caps to 20 entries per meetingId, and clears on stop', async () => {
    expect(formatElapsedStamp(0)).toBe('[00:00]');
    expect(formatElapsedStamp(65)).toBe('[01:05]');
    expect(formatElapsedStamp(3_661)).toBe('[1:01:01]');
    expect(cleanQuickNoteText('  Chốt\tgiá\r\n15tr\u0000\u0007  ')).toBe('Chốt giá 15tr');

    const session = makeSessionArea();
    for (let i = 0; i < LIVE_NOTES_SESSION_MAX + 3; i += 1) {
      await appendSessionLiveNote(session, MEETING_ID, {
        elapsedSeconds: i * 10,
        stamp: formatElapsedStamp(i * 10),
        text: `Note ${i}`,
        isBookmark: false,
        savedAt: '2026-12-14T16:40:00.000Z',
      });
    }
    const stored = await loadSessionLiveNotes(session, MEETING_ID);
    expect(stored).toHaveLength(LIVE_NOTES_SESSION_MAX);
    expect(stored[0]?.text).toBe('Note 3');
    expect(stored.at(-1)?.text).toBe(`Note ${LIVE_NOTES_SESSION_MAX + 2}`);

    // Another meetingId never sees entries from MEETING_ID.
    expect(await loadSessionLiveNotes(session, OTHER_MEETING_ID)).toEqual([]);

    await clearSessionLiveNotes(session);
    expect(session.data[LIVE_NOTES_SESSION_KEY]).toBeUndefined();
    expect(await loadSessionLiveNotes(session, MEETING_ID)).toEqual([]);
  });

  it('detects, applies, and formats canonical 5+1 VI/EN Moment Tags and IME-safe Alt+1..5 shortcuts (#9708, #12365, #12817)', () => {
    expect(CANONICAL_LIVE_MOMENT_TAGS.map((t) => [t.id, t.shortcutDigit])).toEqual([
      ['decision', 1],
      ['pricing', 2],
      ['action', 3],
      ['risk', 4],
      ['question', 5],
    ]);
    expect(LIVE_NOTE_QUICK_TAGS.map((t) => t.id)).toEqual([
      'decision',
      'pricing',
      'action',
      'risk',
      'question',
      'important',
    ]);
    expect(LIVE_NOTE_QUICK_TAGS.map((t) => t.elementId)).toEqual([
      'rec-tag-decision',
      'rec-tag-pricing',
      'rec-tag-action',
      'rec-tag-risk',
      'rec-tag-question',
      'rec-tag-important',
    ]);

    expect(detectLiveNoteQuickTagId('[Quan trọng] Mốc bàn giao', 'vi')).toBe('important');
    expect(detectLiveNoteQuickTagId('[Việc cần làm] Gửi hợp đồng', 'vi')).toBe('action');
    expect(detectLiveNoteQuickTagId('[Quyết định] Chốt giá 15tr', 'vi')).toBe('decision');
    expect(detectLiveNoteQuickTagId('[Giá/Chốt] Giảm 10%', 'vi')).toBe('pricing');
    expect(detectLiveNoteQuickTagId('[Rủi ro] Trễ tiến độ', 'vi')).toBe('risk');
    expect(detectLiveNoteQuickTagId('[Câu hỏi] Khi nào nghiệm thu?', 'vi')).toBe('question');
    expect(detectLiveNoteQuickTagId('[Important] Key milestone', 'en')).toBe('important');
    expect(detectLiveNoteQuickTagId('[Action] Send quote', 'en')).toBe('action');
    expect(detectLiveNoteQuickTagId('[Decision] Finalize scope', 'en')).toBe('decision');
    expect(detectLiveNoteQuickTagId('[Pricing/Deal] 10% discount', 'en')).toBe('pricing');
    expect(detectLiveNoteQuickTagId('[Risk] Tight deadline', 'en')).toBe('risk');
    expect(detectLiveNoteQuickTagId('[Question] Timeline?', 'en')).toBe('question');
    // Recognizes canonical prefixes across both languages.
    expect(detectLiveNoteQuickTagId('[Decision] Chốt giá', 'vi')).toBe('decision');
    expect(detectLiveNoteQuickTagId('[Quyết định] Finalize', 'en')).toBe('decision');
    expect(detectLiveNoteQuickTagId('[Pricing/Deal] Chốt giá', 'vi')).toBe('pricing');
    expect(detectLiveNoteQuickTagId('[Risk] Rủi ro tồn kho', 'vi')).toBe('risk');
    // Preserves unrelated bracketed text.
    expect(detectLiveNoteQuickTagId('[Sprint 12] Chốt giá', 'vi')).toBeNull();
    expect(detectLiveNoteQuickTagId('Chốt giá [Quyết định]', 'vi')).toBeNull();

    // IME-safe Alt+1..5 shortcut resolution (supports macOS Option via event.code and rejects IME/Ctrl/Meta).
    expect(resolveMomentShortcutTag({ altKey: true, code: 'Digit1', key: '¡' })?.id).toBe('decision');
    expect(resolveMomentShortcutTag({ altKey: true, code: 'Digit2', key: '2' })?.id).toBe('pricing');
    expect(resolveMomentShortcutTag({ altKey: true, code: 'Digit3', key: '3' })?.id).toBe('action');
    expect(resolveMomentShortcutTag({ altKey: true, code: 'Digit4', key: '4' })?.id).toBe('risk');
    expect(resolveMomentShortcutTag({ altKey: true, code: 'Digit5', key: '5' })?.id).toBe('question');
    expect(resolveMomentShortcutTag({ altKey: true, code: 'Digit1', isComposing: true })).toBeNull();
    expect(resolveMomentShortcutTag({ altKey: true, code: 'Digit1', keyCode: 229 })).toBeNull();
    expect(resolveMomentShortcutTag({ altKey: true, ctrlKey: true, code: 'Digit1' })).toBeNull();
    expect(resolveMomentShortcutTag({ altKey: true, metaKey: true, code: 'Digit1' })).toBeNull();
    expect(resolveMomentShortcutTag({ altKey: false, code: 'Digit1', key: '1' })).toBeNull();

    // Insertion on empty or plain text.
    expect(applyLiveNoteQuickTagPrefix('', 'decision', 'vi')).toBe('[Quyết định] ');
    expect(applyLiveNoteQuickTagPrefix('Chốt giá 15tr', 'decision', 'vi')).toBe('[Quyết định] Chốt giá 15tr');
    expect(applyLiveNoteQuickTagPrefix('  Send invoice', 'action', 'en')).toBe('[Action] Send invoice');
    expect(applyLiveNoteQuickTagPrefix('Chốt gói năm', 'pricing', 'vi')).toBe('[Giá/Chốt] Chốt gói năm');
    expect(applyLiveNoteQuickTagPrefix('Thiếu kho', 'risk', 'vi')).toBe('[Rủi ro] Thiếu kho');
    expect(applyLiveNoteQuickTagPrefix('Khi nào giao?', 'question', 'vi')).toBe('[Câu hỏi] Khi nào giao?');
    // Unrelated [bracket] text is preserved after the canonical tag.
    expect(applyLiveNoteQuickTagPrefix('[Sprint 12] Chốt giá', 'important', 'vi')).toBe('[Quan trọng] [Sprint 12] Chốt giá');
    // Switching tags never stacks, including across VI <-> EN.
    expect(applyLiveNoteQuickTagPrefix('[Quyết định] Chốt giá', 'action', 'vi')).toBe('[Việc cần làm] Chốt giá');
    expect(applyLiveNoteQuickTagPrefix('[Decision] Chốt giá', 'pricing', 'vi')).toBe('[Giá/Chốt] Chốt giá');
    expect(applyLiveNoteQuickTagPrefix('[Câu hỏi] Khi nào giao?', 'important', 'vi')).toBe('[Quan trọng] Khi nào giao?');
    expect(applyLiveNoteQuickTagPrefix('[Question] Timeline?', 'decision', 'en')).toBe('[Decision] Timeline?');
    expect(applyLiveNoteQuickTagPrefix('[Rủi ro] Trễ hạn', 'question', 'vi')).toBe('[Câu hỏi] Trễ hạn');
    expect(applyLiveNoteQuickTagPrefix('[Việc cần làm]', 'decision', 'en')).toBe('[Decision] ');
    // Respects LIVE_NOTE_TEXT_MAX cap.
    const longBody = 'a'.repeat(LIVE_NOTE_TEXT_MAX);
    expect(applyLiveNoteQuickTagPrefix(longBody, 'action', 'vi')).toHaveLength(LIVE_NOTE_TEXT_MAX);

    // formatMomentBookmarkPayload: empty/whitespace/invisible -> 1-tap [Tag] (no trailing space).
    expect(formatMomentBookmarkPayload('important', 'vi')).toBe('[Quan trọng]');
    expect(formatMomentBookmarkPayload('action', 'vi', '')).toBe('[Việc cần làm]');
    expect(formatMomentBookmarkPayload('decision', 'vi', '   \t\n  ')).toBe('[Quyết định]');
    expect(formatMomentBookmarkPayload('pricing', 'vi', '\u200B\uFEFF')).toBe('[Giá/Chốt]');
    expect(formatMomentBookmarkPayload('risk', 'vi', '')).toBe('[Rủi ro]');
    expect(formatMomentBookmarkPayload('question', 'vi', '')).toBe('[Câu hỏi]');
    expect(formatMomentBookmarkPayload('important', 'en')).toBe('[Important]');
    expect(formatMomentBookmarkPayload('action', 'en', '  ')).toBe('[Action]');
    expect(formatMomentBookmarkPayload('decision', 'en', '')).toBe('[Decision]');
    expect(formatMomentBookmarkPayload('pricing', 'en')).toBe('[Pricing/Deal]');
    expect(formatMomentBookmarkPayload('risk', 'en')).toBe('[Risk]');
    expect(formatMomentBookmarkPayload('question', 'en')).toBe('[Question]');

    // formatMomentBookmarkPayload: non-empty draft -> applies, switches, or toggles off without stacking.
    expect(formatMomentBookmarkPayload('important', 'vi', 'Chốt hợp đồng')).toBe('[Quan trọng] Chốt hợp đồng');
    expect(formatMomentBookmarkPayload('pricing', 'vi', '[Quan trọng] Chốt hợp đồng')).toBe('[Giá/Chốt] Chốt hợp đồng');
    expect(formatMomentBookmarkPayload('pricing', 'vi', '[Giá/Chốt] Chốt hợp đồng')).toBe('Chốt hợp đồng');
    expect(formatMomentBookmarkPayload('decision', 'vi', '[Decision] Chốt hợp đồng')).toBe('Chốt hợp đồng');
    expect(formatMomentBookmarkPayload('question', 'vi', '[Câu hỏi] Khi nào?')).toBe('Khi nào?');
    expect(formatMomentBookmarkPayload('important', 'vi', '[Quan trọng] ')).toBe('');
    expect(formatMomentBookmarkPayload('decision', 'en', '[Câu hỏi] Timeline?')).toBe('[Decision] Timeline?');
    expect(formatMomentBookmarkPayload('important', 'fr' as LiveNoteQuickTagLang)).toBe('[Quan trọng]');
    expect(formatMomentBookmarkPayload('invalid' as LiveNoteQuickTagId, 'vi', '  Ghi chú  ')).toBe('Ghi chú');
  });

  it('exports session live notes chronologically as plain text and returns empty string when empty (#9708)', () => {
    expect(formatSessionLiveNotesForCopy([], 'Đánh dấu')).toBe('');

    const out = formatSessionLiveNotesForCopy(
      [
        {
          elapsedSeconds: 165,
          stamp: '[02:45]',
          text: '★',
          isBookmark: true,
          savedAt: '2026-12-14T16:42:45.000Z',
        },
        {
          elapsedSeconds: 72,
          stamp: '[01:12]',
          text: '[Quyết định]  Chốt giá\n15tr',
          isBookmark: false,
          savedAt: '2026-12-14T16:43:00.000Z',
        },
      ],
      'Đánh dấu',
    );
    expect(out).toBe('[01:12] [Quyết định] Chốt giá 15tr\n[02:45] ★ Đánh dấu');

    const withoutBookmarkLabel = formatSessionLiveNotesForCopy([
      {
        elapsedSeconds: 15,
        stamp: '[00:15]',
        text: '★',
        isBookmark: true,
        savedAt: '2026-12-14T16:40:15.000Z',
      },
    ]);
    expect(withoutBookmarkLabel).toBe('[00:15] ★');
  });
});

describe('session live notes hardening (#10018)', () => {
  const noLoneSurrogate = (value: string) =>
    !/[\uD800-\uDFFF]/.test(value.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));
  const base = { isBookmark: false, savedAt: '2026-12-19T01:00:00.000Z' };

  function slowSessionArea(): ReturnType<typeof makeSessionArea> {
    const area = makeSessionArea();
    const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
    const { get, set, remove } = area;
    area.get = async (key: string) => {
      const out = await get(key);
      await delay();
      return out;
    };
    area.set = async (items: Record<string, unknown>) => {
      await delay();
      await set(items);
    };
    area.remove = async (key: string) => {
      await delay();
      await remove(key);
    };
    return area;
  }

  it('keeps every note when appends run concurrently on slow storage', async () => {
    const session = slowSessionArea();
    await Promise.all(
      [1, 2, 3, 4].map((n) =>
        appendSessionLiveNote(session, MEETING_ID, { ...base, elapsedSeconds: n, stamp: `[00:0${n}]`, text: `n${n}` }),
      ),
    );
    const stored = await loadSessionLiveNotes(session, MEETING_ID);
    expect(stored.map((e) => e.text)).toEqual(['n1', 'n2', 'n3', 'n4']);
  });

  it('does not resurrect a note when clear is queued behind an in-flight append', async () => {
    const session = slowSessionArea();
    const pending = appendSessionLiveNote(session, MEETING_ID, { ...base, elapsedSeconds: 1, stamp: '[00:01]', text: 'a' });
    const cleared = clearSessionLiveNotes(session);
    await Promise.all([pending, cleared]);
    expect(await loadSessionLiveNotes(session, MEETING_ID)).toEqual([]);
    expect(LIVE_NOTES_SESSION_KEY in session.data).toBe(false);
  });

  it('normalizes non-finite elapsed seconds', () => {
    expect(formatElapsedStamp(Number.NaN)).toBe('[00:00]');
    expect(formatElapsedStamp(Number.POSITIVE_INFINITY)).toBe('[00:00]');
    expect(formatElapsedStamp(Number.NEGATIVE_INFINITY)).toBe('[00:00]');
  });

  it('truncates on code points and never leaves a lone surrogate', () => {
    const emoji = '😀'.repeat(LIVE_NOTE_TEXT_MAX + 10);
    const cleaned = cleanQuickNoteText(emoji);
    expect(Array.from(cleaned)).toHaveLength(LIVE_NOTE_TEXT_MAX);
    expect(noLoneSurrogate(cleaned)).toBe(true);
    const tagged = applyLiveNoteQuickTagPrefix(emoji, 'decision', 'en');
    expect(Array.from(tagged)).toHaveLength(LIVE_NOTE_TEXT_MAX);
    expect(noLoneSurrogate(tagged)).toBe(true);
  });

  it('persists sanitized entries on append', async () => {
    const session = makeSessionArea();
    const out = await appendSessionLiveNote(session, MEETING_ID, {
      ...base,
      elapsedSeconds: Number.NaN,
      stamp: '[00:\n09]\u0007',
      text: '😀'.repeat(LIVE_NOTE_TEXT_MAX + 5),
    });
    expect(out[0]?.elapsedSeconds).toBe(0);
    expect(out[0]?.stamp).toBe('[00:00]');
    expect(noLoneSurrogate(out[0]?.text ?? '')).toBe(true);
    expect(Array.from(out[0]?.text ?? '')).toHaveLength(LIVE_NOTE_TEXT_MAX);
  });

  it('copy output strips control chars from stamps and orders non-finite entries first', () => {
    const copy = formatSessionLiveNotesForCopy([
      { ...base, elapsedSeconds: 5, stamp: '[00:05]', text: 'later' },
      { ...base, elapsedSeconds: Number.NaN, stamp: '[00:\n00]\u0000', text: 'first' },
    ]);
    expect(copy).toBe('[00:00] first\n[00:05] later');
  });
});

describe('session live notes hardening (#10277)', () => {
  const noLoneSurrogate = (value: string) =>
    !/[\uD800-\uDFFF]/.test(value.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));
  const base = { isBookmark: false, savedAt: '2026-12-19T10:00:00.000Z' };

  it('never wipes existing saved notes when storage.session.get rejects or returns a non-object', async () => {
    const backing: Record<string, unknown> = {};
    let getMode: 'ok' | 'reject' | 'null' | 'undefined' | 'string' | 'array' = 'ok';
    let setCalls = 0;
    const session: SessionStorageLike = {
      async get(key: string) {
        if (getMode === 'reject') throw new Error('transient session read failure');
        if (getMode === 'null') return null as unknown as Record<string, unknown>;
        if (getMode === 'undefined') return undefined as unknown as Record<string, unknown>;
        if (getMode === 'string') return 'bad' as unknown as Record<string, unknown>;
        if (getMode === 'array') return [] as unknown as Record<string, unknown>;
        return key in backing ? { [key]: backing[key] } : {};
      },
      async set(items: Record<string, unknown>) {
        setCalls += 1;
        Object.assign(backing, items);
      },
      async remove(key: string) {
        delete backing[key];
      },
    };

    await appendSessionLiveNote(session, MEETING_ID, { ...base, elapsedSeconds: 10, stamp: '[00:10]', text: 'n1' });
    await appendSessionLiveNote(session, MEETING_ID, { ...base, elapsedSeconds: 20, stamp: '[00:20]', text: 'n2' });
    expect(setCalls).toBe(2);

    for (const mode of ['reject', 'null', 'undefined', 'string', 'array'] as const) {
      getMode = mode;
      const result = await appendSessionLiveNote(session, MEETING_ID, {
        ...base,
        elapsedSeconds: 30,
        stamp: '[00:30]',
        text: `transient-${mode}`,
      });
      expect(result).toHaveLength(1);
      expect(result[0]?.text).toBe(`transient-${mode}`);
    }
    // None of the transient get failures called set() or wiped n1/n2.
    expect(setCalls).toBe(2);

    getMode = 'ok';
    const loaded = await loadSessionLiveNotes(session, MEETING_ID);
    expect(loaded.map((e) => e.text)).toEqual(['n1', 'n2']);

    const afterRecovery = await appendSessionLiveNote(session, MEETING_ID, {
      ...base,
      elapsedSeconds: 40,
      stamp: '[00:40]',
      text: 'n3',
    });
    expect(setCalls).toBe(3);
    expect(afterRecovery.map((e) => e.text)).toEqual(['n1', 'n2', 'n3']);
  });

  it('serializes loadSessionLiveNotes behind queued clear and append operations in FIFO order', async () => {
    const backing: Record<string, unknown> = {};
    const events: string[] = [];
    const deferredRemove: { resolve: (() => void) | null } = { resolve: null };
    const deferredSet: { resolve: (() => void) | null } = { resolve: null };
    let deferNextRemove = false;
    let deferNextSet = false;

    const session: SessionStorageLike = {
      async get(key: string) {
        events.push('get');
        return key in backing ? { [key]: backing[key] } : {};
      },
      async set(items: Record<string, unknown>) {
        events.push('set:start');
        if (deferNextSet) {
          deferNextSet = false;
          await new Promise<void>((resolve) => {
            deferredSet.resolve = resolve;
          });
        }
        Object.assign(backing, items);
        events.push('set:end');
      },
      async remove(key: string) {
        events.push('remove:start');
        if (deferNextRemove) {
          deferNextRemove = false;
          await new Promise<void>((resolve) => {
            deferredRemove.resolve = resolve;
          });
        }
        delete backing[key];
        events.push('remove:end');
      },
    };

    await appendSessionLiveNote(session, MEETING_ID, { ...base, elapsedSeconds: 5, stamp: '[00:05]', text: 'before-clear' });
    events.length = 0;

    // Queue a clear followed immediately by a load: load must wait and see [].
    deferNextRemove = true;
    const clearPromise = clearSessionLiveNotes(session);
    const loadAfterClear = loadSessionLiveNotes(session, MEETING_ID);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(['remove:start']);
    expect(deferredRemove.resolve).not.toBeNull();
    deferredRemove.resolve?.();
    const [, afterClearEntries] = await Promise.all([clearPromise, loadAfterClear]);
    expect(afterClearEntries).toEqual([]);
    expect(events).toEqual(['remove:start', 'remove:end', 'get']);

    // Queue an append followed immediately by a load: load must wait and see the appended entry.
    events.length = 0;
    deferNextSet = true;
    const appendPromise = appendSessionLiveNote(session, MEETING_ID, {
      ...base,
      elapsedSeconds: 12,
      stamp: '[00:12]',
      text: 'after-append',
    });
    const loadAfterAppend = loadSessionLiveNotes(session, MEETING_ID);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(['get', 'set:start']);
    expect(deferredSet.resolve).not.toBeNull();
    deferredSet.resolve?.();
    const [, afterAppendEntries] = await Promise.all([appendPromise, loadAfterAppend]);
    expect(afterAppendEntries.map((e) => e.text)).toEqual(['after-append']);
    expect(events).toEqual(['get', 'set:start', 'set:end', 'get']);
  });

  it('normalizes Vietnamese NFD quick-tag prefixes and strips leading Cf/zero-width chars without stacking', () => {
    const nfdImportant = '[Quan trọng] Điểm nhấn'.normalize('NFD');
    const nfdDecision = '[Quyết định] Chốt giá 15tr'.normalize('NFD');
    const nfdAction = '[Việc cần làm] Gửi hợp đồng'.normalize('NFD');
    const nfdPricing = '[Giá/Chốt] 15tr/tháng'.normalize('NFD');
    const nfdLegacyQuestion = '[Câu hỏi] Khi nào giao hàng?'.normalize('NFD');

    expect(detectLiveNoteQuickTagId(nfdImportant, 'vi')).toBe('important');
    expect(detectLiveNoteQuickTagId(nfdDecision, 'vi')).toBe('decision');
    expect(detectLiveNoteQuickTagId(nfdAction, 'vi')).toBe('action');
    expect(detectLiveNoteQuickTagId(nfdPricing, 'vi')).toBe('pricing');
    expect(detectLiveNoteQuickTagId(nfdLegacyQuestion, 'vi')).toBe('question');
    expect(detectLiveNoteQuickTagId(`\u200B\uFEFF\u202E ${nfdDecision}`, 'vi')).toBe('decision');
    expect(detectLiveNoteQuickTagId('\u200B[Decision]\u200B Finalize', 'en')).toBe('decision');
    expect(detectLiveNoteQuickTagId('[Decision]\u202EChốt', 'en')).toBeNull();
    expect(detectLiveNoteQuickTagId('[Quyết định]Chốt'.normalize('NFD'), 'vi')).toBeNull();

    // Re-applying or switching tags on NFD input replaces cleanly in NFC with zero stacking.
    expect(applyLiveNoteQuickTagPrefix(nfdDecision, 'decision', 'vi')).toBe('[Quyết định] Chốt giá 15tr');
    expect(applyLiveNoteQuickTagPrefix(nfdDecision, 'action', 'vi')).toBe('[Việc cần làm] Chốt giá 15tr');
    expect(applyLiveNoteQuickTagPrefix(nfdAction, 'pricing', 'vi')).toBe('[Giá/Chốt] Gửi hợp đồng');
    expect(applyLiveNoteQuickTagPrefix(nfdLegacyQuestion, 'decision', 'en')).toBe('[Decision] Khi nào giao hàng?');
    expect(formatMomentBookmarkPayload('important', 'vi', nfdImportant)).toBe('Điểm nhấn');
    expect(applyLiveNoteQuickTagPrefix(`\u200B\uFEFF ${nfdDecision}`, 'action', 'vi')).toBe(
      '[Việc cần làm] Chốt giá 15tr',
    );
    expect(applyLiveNoteQuickTagPrefix('[Việc cần làm]'.normalize('NFD'), 'decision', 'en')).toBe('[Decision] ');
    expect(applyLiveNoteQuickTagPrefix('\u200B\uFEFFChốt giá'.normalize('NFD'), 'decision', 'vi')).toBe(
      '[Quyết định] Chốt giá',
    );
  });

  it('strips Cc, Cf/bidi, and unpaired UTF-16 surrogates across cleaner, parser, sanitizer, and copy formatter', async () => {
    const dirty = '  \uFEFFChốt \u202Egiá\u202C \u206615tr\u2069\u200B\u00AD\u0007\u007F\u009F\uDC00\uD800\uDB40\uDC01 \uD800😀  ';
    const cleaned = cleanQuickNoteText(dirty);
    expect(cleaned).toBe('Chốt giá 15tr 😀');
    expect(noLoneSurrogate(cleaned)).toBe(true);

    const parsed = readSessionLiveNotes(
      {
        meetingId: MEETING_ID,
        entries: [
          {
            elapsedSeconds: 65,
            stamp: '[01:05]\u202E\uD800',
            text: 'Chốt\u202E giá\u0007\uDC00',
            isBookmark: false,
            savedAt: '2026-12-19T10:00:00.000Z\u200B\uD800\u0000',
          },
        ],
      },
      MEETING_ID,
    );
    expect(parsed).toEqual([
      {
        elapsedSeconds: 65,
        stamp: '[01:05]',
        text: 'Chốt giá',
        isBookmark: false,
        savedAt: '2026-12-19T10:00:00.000Z',
      },
    ]);

    const session = makeSessionArea();
    const appended = await appendSessionLiveNote(session, MEETING_ID, {
      elapsedSeconds: 70,
      stamp: '\u200B[01:10]\uD800',
      text: 'Gửi\u202E hợp\u0000 đồng\uDC00',
      isBookmark: false,
      savedAt: '\uFEFF2026-12-19T10:01:00.000Z\uD800',
    });
    expect(appended).toEqual([
      {
        elapsedSeconds: 70,
        stamp: '[01:10]',
        text: 'Gửi hợp đồng',
        isBookmark: false,
        savedAt: '2026-12-19T10:01:00.000Z',
      },
    ]);

    const copied = formatSessionLiveNotesForCopy(
      [
        {
          elapsedSeconds: 10,
          stamp: '[00:10]\u202E\uD800',
          text: 'Báo\u200B giá\uDC00\u0007',
          isBookmark: false,
          savedAt: base.savedAt,
        },
        {
          elapsedSeconds: 20,
          stamp: '[00:20]\uFEFF',
          text: '★',
          isBookmark: true,
          savedAt: base.savedAt,
        },
      ],
      'Đánh\u202E dấu\uD800',
    );
    expect(copied).toBe('[00:10] Báo giá\n[00:20] ★ Đánh dấu');
  });

  it('bounds huge string clamping and readSessionLiveNotes scanning on oversized arrays', () => {
    const hugeAscii = 'a'.repeat(250_000);
    expect(cleanQuickNoteText(hugeAscii)).toHaveLength(LIVE_NOTE_TEXT_MAX);

    const hugeEmoji = '😀'.repeat(100_000);
    const clampedEmoji = cleanQuickNoteText(hugeEmoji);
    expect(Array.from(clampedEmoji)).toHaveLength(LIVE_NOTE_TEXT_MAX);
    expect(noLoneSurrogate(clampedEmoji)).toBe(true);

    // Oversized valid entries array: stops after collecting LIVE_NOTES_SESSION_MAX from the tail.
    const validTarget = Array.from({ length: 50_000 }, (_, i) => ({
      elapsedSeconds: i,
      stamp: formatElapsedStamp(i),
      text: `note-${i}`,
      isBookmark: false,
      savedAt: base.savedAt,
    }));
    let validIndexReads = 0;
    const validProxy = new Proxy(validTarget, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) validIndexReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const tailValid = readSessionLiveNotes({ meetingId: MEETING_ID, entries: validProxy }, MEETING_ID);
    expect(tailValid).toHaveLength(LIVE_NOTES_SESSION_MAX);
    expect(tailValid[0]?.text).toBe(`note-${50_000 - LIVE_NOTES_SESSION_MAX}`);
    expect(tailValid.at(-1)?.text).toBe('note-49999');
    expect(validIndexReads).toBe(LIVE_NOTES_SESSION_MAX);

    // Oversized invalid entries array: scan window is bounded without iterating the entire array.
    const invalidTarget: unknown[] = Array.from({ length: 50_000 }, () => null);
    let invalidIndexReads = 0;
    const invalidProxy = new Proxy(invalidTarget, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) invalidIndexReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const tailInvalid = readSessionLiveNotes({ meetingId: MEETING_ID, entries: invalidProxy }, MEETING_ID);
    expect(tailInvalid).toEqual([]);
    expect(invalidIndexReads).toBeLessThanOrEqual(LIVE_NOTES_SESSION_MAX * 5);
  });

  it('rejects blank/non-string meetingId, clamps huge elapsedSeconds, falls back on blank stamp, and guards non-string text', async () => {
    const session = makeSessionArea();
    for (const badId of ['', '   ', '\t\n', null as unknown as string, 123 as unknown as string]) {
      expect(
        readSessionLiveNotes(
          { meetingId: badId, entries: [{ ...base, elapsedSeconds: 5, stamp: '[00:05]', text: 'x' }] },
          badId,
        ),
      ).toEqual([]);
      expect(await loadSessionLiveNotes(session, badId)).toEqual([]);
      const returned = await appendSessionLiveNote(session, badId, {
        ...base,
        elapsedSeconds: 5,
        stamp: '[00:05]',
        text: 'x',
      });
      expect(returned).toHaveLength(1);
      expect(session.data[LIVE_NOTES_SESSION_KEY]).toBeUndefined();
    }

    // Clamp huge elapsedSeconds so stamps never truncate mid-bracket.
    expect(formatElapsedStamp(LIVE_NOTE_ELAPSED_MAX)).toBe('[999:59:59]');
    expect(formatElapsedStamp(LIVE_NOTE_ELAPSED_MAX + 1)).toBe('[999:59:59]');
    expect(formatElapsedStamp(Number.MAX_SAFE_INTEGER)).toBe('[999:59:59]');

    const parsedHugeAndBlank = readSessionLiveNotes(
      {
        meetingId: MEETING_ID,
        entries: [
          {
            elapsedSeconds: Number.MAX_SAFE_INTEGER,
            stamp: '   \u200B\u0007\uD800 ',
            text: 'overflow elapsed',
            isBookmark: false,
            savedAt: base.savedAt,
          },
          {
            elapsedSeconds: 125,
            stamp: '',
            text: 'blank stamp',
            isBookmark: false,
            savedAt: base.savedAt,
          },
        ],
      },
      MEETING_ID,
    );
    expect(parsedHugeAndBlank[0]?.elapsedSeconds).toBe(LIVE_NOTE_ELAPSED_MAX);
    expect(parsedHugeAndBlank[0]?.stamp).toBe('[999:59:59]');
    expect(parsedHugeAndBlank[1]?.stamp).toBe('[02:05]');

    // Non-string entry.text, non-string stamp, null, and array entries never throw in formatSessionLiveNotesForCopy.
    const malformedEntries = [
      null as unknown as LiveNoteSessionEntry,
      [] as unknown as LiveNoteSessionEntry,
      {
        elapsedSeconds: 15,
        stamp: null as unknown as string,
        text: null as unknown as string,
        isBookmark: false,
        savedAt: base.savedAt,
      },
      {
        elapsedSeconds: Number.MAX_SAFE_INTEGER,
        stamp: '' as string,
        text: 42 as unknown as string,
        isBookmark: false,
        savedAt: base.savedAt,
      },
      {
        elapsedSeconds: 30,
        stamp: '[00:30]',
        text: 'Valid note',
        isBookmark: false,
        savedAt: base.savedAt,
      },
    ];
    expect(formatSessionLiveNotesForCopy(malformedEntries)).toBe('[00:15]\n[00:30] Valid note\n[999:59:59]');
  });
});

describe('bilingual live quick notes strings (#8827, #9708, #12365)', () => {
  it('keeps all live quick-note and moment bookmark strings <= 75 chars without em dashes in both VI and EN', () => {
    const keys = [
      'recBookmark',
      'recBookmarkLabel',
      'recQuickTagGroupLabel',
      'recMomentRisk',
      'recMomentQuestion',
      'recMomentSaved',
      'recMomentQueued',
      'consentRemembered',
      'recNoteTimestampTitle',
      'recNoteTimestampFrozenTitle',
      'recQuickNoteLabel',
      'recQuickNotePlaceholder',
      'recQuickNoteSave',
      'recBookmarkSaved',
      'recNoteSaved',
      'recNoteQueued',
      'recSyncSaved',
      'recSyncQueued',
      'recSyncFailed',
      'recQueueFull',
      'floatingBarLabel',
      'floatingBarDragLabel',
      'floatingBarCollapse',
      'floatingBarExpand',
      'floatingBarNotePlaceholder',
      'floatingBarNoteSave',
      'floatingBarPause',
      'floatingBarResume',
      'floatingBarStop',
      'floatingBarStatusSaved',
      'floatingBarStatusQueued',
      'floatingBarStatusError',
      'recNoteTooLong',
      'recNoteEnded',
      'recNoteFailed',
      'recNotesListLabel',
      'recNotesCount',
      'recNotesCopy',
      'recNotesCopyLabel',
      'recNotesCopied',
      'recNotesCopyFailed',
    ] as const;
    for (const key of keys) {
      for (const dict of [VIETNAMESE, ENGLISH]) {
        const text = dict[key];
        expect(text.length, `${key}`).toBeGreaterThan(0);
        expect(text.length, `${key}`).toBeLessThanOrEqual(75);
        expect(text, `${key}`).not.toContain('\u2014');
      }
    }
    for (const tag of LIVE_NOTE_QUICK_TAGS) {
      expect(momentTagLabel(tag.id, VIETNAMESE)).toBe(tag.labels.vi);
      expect(momentTagLabel(tag.id, ENGLISH)).toBe(tag.labels.en);
      expect(momentTagLabel(tag.id, VIETNAMESE)).not.toContain('\u2014');
      expect(momentTagLabel(tag.id, ENGLISH)).not.toContain('\u2014');
    }
  });
});

describe('extension popup active-recording bookmark and quick note UI (#8827)', () => {
  interface FakeEvent {
    key: string;
    prevented: boolean;
    preventDefault: () => void;
  }

  interface FakeNode {
    tag: string;
    id: string;
    className: string;
    value: string;
    disabled: boolean;
    hidden: boolean;
    attributes: Record<string, string>;
    children: Array<FakeNode | string>;
    listeners: Map<string, Array<(event?: FakeEvent) => void>>;
    isConnected: boolean;
    textContent: string;
    selectionStart: number;
    selectionEnd: number;
    setAttribute: (k: string, v: string) => void;
    removeAttribute: (k: string) => void;
    append: (...items: Array<FakeNode | string>) => void;
    replaceChildren: (...items: Array<FakeNode | string>) => void;
    addEventListener: (event: string, cb: (event?: FakeEvent) => void) => void;
    after: () => void;
    remove: () => void;
    focus: () => void;
    setSelectionRange: (start: number, end: number) => void;
    click: () => void;
    pressKey: (key: string) => FakeEvent;
    setValue: (next: string) => void;
    textContentValue: () => string;
  }

  function makeFakeNode(
    tag: string,
    idMap: Map<string, FakeNode>,
    rootRef: { current: FakeNode | null },
    focusRef: { active: FakeNode | null },
  ): FakeNode {
    const node: FakeNode = {
      tag,
      id: '',
      className: '',
      value: '',
      disabled: false,
      hidden: false,
      attributes: {},
      children: [],
      listeners: new Map(),
      isConnected: false,
      selectionStart: 0,
      selectionEnd: 0,
      get textContent() {
        return node.textContentValue();
      },
      set textContent(next: string) {
        node.children = next ? [next] : [];
      },
      setAttribute(k, v) {
        node.attributes[k] = v;
        if (k === 'id') {
          node.id = v;
          idMap.set(v, node);
        } else if (k === 'class') {
          node.className = v;
        } else if (k === 'value') {
          node.value = v;
        }
      },
      removeAttribute(k) {
        delete node.attributes[k];
      },
      append(...items) {
        for (const item of items) {
          node.children.push(item);
          if (typeof item !== 'string') markConnected(item, node.isConnected);
        }
      },
      replaceChildren(...items) {
        for (const child of node.children) {
          if (typeof child !== 'string') markConnected(child, false);
        }
        node.children = [];
        node.append(...items);
        if (rootRef.current) rebuildIds(rootRef.current, idMap);
      },
      addEventListener(event, cb) {
        const list = node.listeners.get(event) ?? [];
        list.push(cb);
        node.listeners.set(event, list);
      },
      after() {},
      remove() {},
      focus() {
        focusRef.active = node;
      },
      setSelectionRange(start, end) {
        node.selectionStart = start;
        node.selectionEnd = end;
      },
      click() {
        for (const cb of node.listeners.get('click') ?? []) cb();
      },
      pressKey(key) {
        const event: FakeEvent = {
          key,
          prevented: false,
          preventDefault() {
            event.prevented = true;
          },
        };
        for (const cb of node.listeners.get('keydown') ?? []) cb(event);
        return event;
      },
      setValue(next) {
        node.value = next;
        for (const cb of node.listeners.get('input') ?? []) cb();
      },
      textContentValue() {
        return node.children.map((c) => (typeof c === 'string' ? c : c.textContentValue())).join('');
      },
    };
    return node;
  }

  function markConnected(node: FakeNode, connected: boolean): void {
    node.isConnected = connected;
    for (const c of node.children) {
      if (typeof c !== 'string') markConnected(c, connected);
    }
  }

  function rebuildIds(root: FakeNode, idMap: Map<string, FakeNode>): void {
    idMap.clear();
    const visit = (n: FakeNode) => {
      if (n.id) idMap.set(n.id, n);
      for (const c of n.children) {
        if (typeof c !== 'string') visit(c);
      }
    };
    visit(root);
  }

  const settle = async () => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it('appends bookmarks and Enter quick notes into session list and clears chrome.storage.session on stop', async () => {
    vi.resetModules();
    const idMap = new Map<string, FakeNode>();
    const rootRef: { current: FakeNode | null } = { current: null };
    const focusRef: { active: FakeNode | null } = { active: null };
    const root = makeFakeNode('div', idMap, rootRef, focusRef);
    root.id = 'root';
    root.isConnected = true;
    rootRef.current = root;

    const sessionData: Record<string, unknown> = {};
    const startedAt = Date.now() - 65_000;
    const localData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        activeOrg: 'org-1',
        accounts: {
          'org-1': {
            orgId: 'org-1',
            orgSlug: 'demo',
            orgName: 'Demo',
            token: `crx_${'b'.repeat(43)}`,
            tokenId: 'tok-1',
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
        },
        enabled: { meetings: true },
      },
      [RECORDING_KEY]: {
        meetingId: MEETING_ID,
        title: 'Họp triển khai',
        startedAt,
        orgId: 'org-1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
    };

    const appendedPayloads: Array<Record<string, unknown>> = [];

    vi.stubGlobal('document', {
      getElementById: (id: string) => (id === 'root' ? root : idMap.get(id) ?? null),
      createElement: (tag: string) => makeFakeNode(tag, idMap, rootRef, focusRef),
    });
    vi.stubGlobal('IDBKeyRange', {
      bound: (lower: unknown, upper: unknown) => ({ lower, upper }),
    });
    vi.stubGlobal('indexedDB', {
      databases: async () => [],
      open: () => {
        const db = {
          objectStoreNames: { contains: () => true },
          onversionchange: null as null | (() => void),
          close: () => undefined,
          transaction: () => ({
            oncomplete: null as null | (() => void),
            onerror: null as null | (() => void),
            onabort: null as null | (() => void),
            error: null as null | Error,
            objectStore: () => ({
              getAll: () => {
                const req = { result: [] as unknown[], onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
            }),
          }),
        };
        const openReq = { result: db, onsuccess: null as null | (() => void), onerror: null as null | (() => void), onupgradeneeded: null as null | (() => void) };
        queueMicrotask(() => openReq.onsuccess?.());
        return openReq;
      },
    });
    vi.stubGlobal('navigator', { language: 'vi', userAgent: 'Chrome', clipboard: { writeText: async () => undefined } });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/extension/me')) {
        return jsonResponse(200, {
          tokenId: 'tok-1',
          orgId: 'org-1',
          orgSlug: 'demo',
          orgName: 'Demo',
          scopes: ['meetings'],
          expiresAt: '2027-01-01T00:00:00.000Z',
          features: { meetings: true, agenda: false, notes: false },
        });
      }
      if (url.endsWith('/api/rpc/meetings/notesAppend')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> };
        appendedPayloads.push(parsed.json);
        return jsonResponse(200, {
          json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-14T16:45:00.000Z' },
        });
      }
      if (url.endsWith('/api/config')) {
        return jsonResponse(200, { uploads: 'direct', modules: ['meetings'] });
      }
      return jsonResponse(200, { json: {} });
    });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      runtime: {
        getManifest: () => ({ web_accessible_resources: [] }),
        getURL: (p: string) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p}`,
        sendMessage: async (msg: { type?: string }) => {
          if (msg.type === 'stop') {
            delete localData[RECORDING_KEY];
            return { ok: true, uploaded: true, meetingId: MEETING_ID };
          }
          return { ok: false, reason: 'idle' };
        },
      },
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in localData).map((k) => [k, localData[k]]));
          },
          set: async (items: Record<string, unknown>) => Object.assign(localData, items),
          remove: async (key: string) => {
            delete localData[key];
          },
        },
        session: makeSessionArea(sessionData),
      },
      permissions: {
        contains: async () => true,
        request: async () => true,
        remove: async () => true,
      },
      tabs: { query: async () => [{ id: 1, url: 'https://meet.google.com/abc' }], create: async () => undefined },
    });

    try {
      await import('../src/popup.ts');
      await settle();

      const bookmarkBtn = idMap.get('rec-bookmark');
      const noteInput = idMap.get('rec-note-input');
      const stopBtn = idMap.get('stop-recording');
      expect(bookmarkBtn).toBeDefined();
      expect(noteInput).toBeDefined();
      expect(stopBtn).toBeDefined();

      // 1-click bookmark
      bookmarkBtn!.click();
      await settle();
      expect(appendedPayloads).toHaveLength(1);
      expect(appendedPayloads[0]?.meetingId).toBe(MEETING_ID);
      expect('text' in (appendedPayloads[0] ?? {})).toBe(false);

      // Quick note submitted with Enter
      noteInput!.setValue('Chốt hợp đồng <script>alert(1)</script>');
      const enterEv = noteInput!.pressKey('Enter');
      expect(enterEv.prevented).toBe(true);
      await settle();

      expect(appendedPayloads).toHaveLength(2);
      expect(appendedPayloads[1]?.text).toBe('Chốt hợp đồng <script>alert(1)</script>');
      expect(noteInput!.value).toBe('');

      const listEl = idMap.get('rec-notes-list');
      expect(listEl?.hidden).toBe(false);
      expect(listEl?.textContentValue()).toContain('Chốt hợp đồng <script>alert(1)</script>');
      expect(listEl?.textContentValue()).toContain('★');
      expect(sessionData[LIVE_NOTES_SESSION_KEY]).toBeDefined();

      // Stopping recording clears session-only live notes automatically.
      stopBtn!.click();
      await settle();
      expect(sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('supports 1-tap Moment Bookmarks on empty input, prefix/toggle on typed notes, frozen [mm:ss], concurrent guard, and 1-click session copy (#9708, #12365)', async () => {
    vi.resetModules();
    const idMap = new Map<string, FakeNode>();
    const rootRef: { current: FakeNode | null } = { current: null };
    const focusRef: { active: FakeNode | null } = { active: null };
    const root = makeFakeNode('div', idMap, rootRef, focusRef);
    root.id = 'root';
    root.isConnected = true;
    rootRef.current = root;

    const sessionData: Record<string, unknown> = {};
    const baseNow = Date.parse('2026-12-17T10:00:00.000Z');
    let nowMs = baseNow + 65_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const localData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        activeOrg: 'org-1',
        accounts: {
          'org-1': {
            orgId: 'org-1',
            orgSlug: 'demo',
            orgName: 'Demo',
            token: `crx_${'b'.repeat(43)}`,
            tokenId: 'tok-1',
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
        },
        enabled: { meetings: true },
      },
      [RECORDING_KEY]: {
        meetingId: MEETING_ID,
        title: 'Họp triển khai',
        startedAt: baseNow,
        orgId: 'org-1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
    };

    let failNextAppend = false;
    let deferNextAppend = false;
    const deferredAppend: { resolve: (() => void) | null } = { resolve: null };
    const appendedPayloads: Array<Record<string, unknown>> = [];
    const copiedTexts: string[] = [];
    let failCopy = false;
    const deferredCopy: { resolve: (() => void) | null } = { resolve: null };
    let deferNextCopy = false;

    vi.stubGlobal('document', {
      getElementById: (id: string) => (id === 'root' ? root : idMap.get(id) ?? null),
      createElement: (tag: string) => makeFakeNode(tag, idMap, rootRef, focusRef),
    });
    vi.stubGlobal('IDBKeyRange', {
      bound: (lower: unknown, upper: unknown) => ({ lower, upper }),
    });
    vi.stubGlobal('indexedDB', {
      databases: async () => [],
      open: () => {
        const db = {
          objectStoreNames: { contains: () => true },
          onversionchange: null as null | (() => void),
          close: () => undefined,
          transaction: () => ({
            oncomplete: null as null | (() => void),
            onerror: null as null | (() => void),
            onabort: null as null | (() => void),
            error: null as null | Error,
            objectStore: () => ({
              getAll: () => {
                const req = { result: [] as unknown[], onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
            }),
          }),
        };
        const openReq = { result: db, onsuccess: null as null | (() => void), onerror: null as null | (() => void), onupgradeneeded: null as null | (() => void) };
        queueMicrotask(() => openReq.onsuccess?.());
        return openReq;
      },
    });
    vi.stubGlobal('navigator', {
      language: 'vi',
      userAgent: 'Chrome',
      clipboard: {
        writeText: async (text: string) => {
          if (deferNextCopy) {
            deferNextCopy = false;
            copiedTexts.push(text);
            await new Promise<void>((resolve) => {
              deferredCopy.resolve = resolve;
            });
            return;
          }
          if (failCopy) throw new Error('clipboard denied');
          copiedTexts.push(text);
        },
      },
    });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/extension/me')) {
        return jsonResponse(200, {
          tokenId: 'tok-1',
          orgId: 'org-1',
          orgSlug: 'demo',
          orgName: 'Demo',
          scopes: ['meetings'],
          expiresAt: '2027-01-01T00:00:00.000Z',
          features: { meetings: true, agenda: false, notes: false },
        });
      }
      if (url.endsWith('/api/rpc/meetings/notesAppend')) {
        if (deferNextAppend) {
          deferNextAppend = false;
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> };
          appendedPayloads.push(parsed.json);
          await new Promise<void>((resolve) => {
            deferredAppend.resolve = resolve;
          });
          return jsonResponse(200, {
            json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-17T10:01:05.000Z' },
          });
        }
        if (failNextAppend) {
          failNextAppend = false;
          return jsonResponse(500, { json: { code: 'INTERNAL', message: 'boom' } });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> };
        appendedPayloads.push(parsed.json);
        return jsonResponse(200, {
          json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-17T10:01:05.000Z' },
        });
      }
      if (url.endsWith('/api/config')) {
        return jsonResponse(200, { uploads: 'direct', modules: ['meetings'] });
      }
      return jsonResponse(200, { json: {} });
    });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      runtime: {
        getManifest: () => ({ web_accessible_resources: [] }),
        getURL: (p: string) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p}`,
        sendMessage: async (msg: { type?: string }) => {
          if (msg.type === 'stop') {
            delete localData[RECORDING_KEY];
            return { ok: true, uploaded: true, meetingId: MEETING_ID };
          }
          return { ok: false, reason: 'idle' };
        },
      },
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in localData).map((k) => [k, localData[k]]));
          },
          set: async (items: Record<string, unknown>) => Object.assign(localData, items),
          remove: async (key: string) => {
            delete localData[key];
          },
        },
        session: makeSessionArea(sessionData),
      },
      permissions: { contains: async () => true, request: async () => true, remove: async () => true },
      tabs: { query: async () => [{ id: 1, url: 'https://meet.google.com/abc' }], create: async () => undefined },
    });

    try {
      await import('../src/popup.ts');
      await settle();

      const importantChip = idMap.get('rec-tag-important')!;
      const actionChip = idMap.get('rec-tag-action')!;
      const decisionChip = idMap.get('rec-tag-decision')!;
      const pricingChip = idMap.get('rec-tag-pricing')!;
      const riskChip = idMap.get('rec-tag-risk')!;
      const questionChip = idMap.get('rec-tag-question')!;
      const timestampEl = idMap.get('rec-note-timestamp')!;
      const noteInput = idMap.get('rec-note-input')!;
      const notesHeader = idMap.get('rec-notes-header')!;
      const listEl = idMap.get('rec-notes-list')!;
      const copyBtn = idMap.get('rec-notes-copy')!;
      const statusEl = idMap.get('rec-note-status')!;

      expect(idMap.get('rec-tag-grid')).toBeDefined();
      expect(importantChip.textContent).toBe('Quan trọng');
      expect(actionChip.textContent).toBe('Việc cần làm');
      expect(decisionChip.textContent).toBe('Quyết định');
      expect(pricingChip.textContent).toBe('Giá/Chốt');
      expect(riskChip.textContent).toBe('Rủi ro');
      expect(questionChip.textContent).toBe('Câu hỏi');
      expect(decisionChip.attributes['aria-keyshortcuts']).toBe('Alt+1');
      expect(pricingChip.attributes['aria-keyshortcuts']).toBe('Alt+2');
      expect(actionChip.attributes['aria-keyshortcuts']).toBe('Alt+3');
      expect(riskChip.attributes['aria-keyshortcuts']).toBe('Alt+4');
      expect(questionChip.attributes['aria-keyshortcuts']).toBe('Alt+5');
      expect(noteInput.attributes['aria-describedby']).toBe('rec-note-timestamp');
      expect(timestampEl.textContent).toBe('[01:05]');
      expect(timestampEl.attributes['data-frozen']).toBe('false');
      expect(notesHeader.hidden).toBe(true);

      // 1-tap Moment Bookmark on empty input saves [Quan trọng] immediately and guards concurrent duplicate clicks.
      deferNextAppend = true;
      importantChip.click();
      expect(importantChip.disabled).toBe(true);
      expect(pricingChip.disabled).toBe(true);
      pricingChip.click();
      await vi.waitFor(() => {
        expect(appendedPayloads).toHaveLength(1);
        expect(deferredAppend.resolve).not.toBeNull();
      });
      expect(importantChip.disabled).toBe(true);
      deferredAppend.resolve?.();
      await settle();

      expect(appendedPayloads).toEqual([
        {
          meetingId: MEETING_ID,
          elapsedSeconds: 65,
          text: '[Quan trọng]',
        },
      ]);
      expect(importantChip.disabled).toBe(false);
      expect(focusRef.active).toBe(importantChip);
      expect(statusEl.textContent).toBe('Đã đánh dấu [01:05] · Quan trọng');
      expect(notesHeader.hidden).toBe(false);
      expect(idMap.get('rec-notes-count')?.textContent).toBe('Ghi chú phiên này (1)');
      expect(listEl.textContentValue()).toContain('[Quan trọng]');

      // Typing a note freezes timestamp; clicking Moment Tag pills prefixes, switches, and toggles off cleanly without submitting.
      nowMs = baseNow + 80_000;
      noteInput.setValue('Gửi báo giá');
      expect(timestampEl.textContent).toBe('[01:20]');
      expect(timestampEl.attributes['data-frozen']).toBe('true');

      nowMs = baseNow + 90_000;
      decisionChip.click();
      expect(appendedPayloads).toHaveLength(1);
      expect(noteInput.value).toBe('[Quyết định] Gửi báo giá');
      expect(decisionChip.attributes['aria-pressed']).toBe('true');
      expect(actionChip.attributes['aria-pressed']).toBe('false');
      expect(focusRef.active).toBe(noteInput);
      expect(noteInput.selectionStart).toBe('[Quyết định] Gửi báo giá'.length);
      expect(noteInput.selectionEnd).toBe('[Quyết định] Gửi báo giá'.length);

      actionChip.click();
      expect(noteInput.value).toBe('[Việc cần làm] Gửi báo giá');
      expect(actionChip.attributes['aria-pressed']).toBe('true');
      expect(decisionChip.attributes['aria-pressed']).toBe('false');
      expect(timestampEl.textContent).toBe('[01:20]');
      expect(timestampEl.attributes['data-frozen']).toBe('true');

      // Re-clicking active tag toggles prefix off cleanly.
      actionChip.click();
      expect(noteInput.value).toBe('Gửi báo giá');
      expect(actionChip.attributes['aria-pressed']).toBe('false');
      expect(timestampEl.textContent).toBe('[01:20]');

      // Re-apply action tag before saving.
      actionChip.click();
      expect(noteInput.value).toBe('[Việc cần làm] Gửi báo giá');
      expect(actionChip.attributes['aria-pressed']).toBe('true');

      // Failed save preserves draft and frozen anchor.
      failNextAppend = true;
      noteInput.pressKey('Enter');
      await settle();
      expect(noteInput.value).toBe('[Việc cần làm] Gửi báo giá');
      expect(timestampEl.textContent).toBe('[01:20]');
      expect(timestampEl.attributes['data-frozen']).toBe('true');
      expect(statusEl.textContent).toBe(VIETNAMESE.recNoteFailed);

      // Subsequent save succeeds at the frozen 80s anchor, clears input, unfreezes badge, and updates count.
      noteInput.pressKey('Enter');
      await settle();
      expect(appendedPayloads).toHaveLength(2);
      expect(appendedPayloads[1]).toEqual({
        meetingId: MEETING_ID,
        elapsedSeconds: 80,
        text: '[Việc cần làm] Gửi báo giá',
      });
      expect(noteInput.value).toBe('');
      expect(actionChip.attributes['aria-pressed']).toBe('false');
      expect(timestampEl.textContent).toBe('[01:30]');
      expect(timestampEl.attributes['data-frozen']).toBe('false');
      expect(notesHeader.hidden).toBe(false);
      expect(idMap.get('rec-notes-count')?.textContent).toBe('Ghi chú phiên này (2)');

      // 1-click copy writes chronological plain-text notes and announces success.
      copyBtn.click();
      await settle();
      expect(copiedTexts).toEqual(['[01:05] [Quan trọng]\n[01:20] [Việc cần làm] Gửi báo giá']);
      expect(statusEl.textContent).toBe(VIETNAMESE.recNotesCopied);

      // Clipboard failure surfaces error status inline.
      failCopy = true;
      copyBtn.click();
      await settle();
      expect(statusEl.textContent).toBe(VIETNAMESE.recNotesCopyFailed);
      expect(statusEl.className).toContain('is-error');

      // Stale copy completion after stop recording is ignored safely.
      failCopy = false;
      deferNextCopy = true;
      copyBtn.click();
      idMap.get('stop-recording')!.click();
      await settle();
      expect(deferredCopy.resolve).not.toBeNull();
      deferredCopy.resolve?.();
      await settle();
      expect(statusEl.textContent).toBe(VIETNAMESE.recNotesCopyFailed);
    } finally {
      root.replaceChildren();
      nowSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('uses frozen elapsed timestamp for 1-tap Moment Bookmarks while paused and clears session notes on org switch and sign-out (#12365)', async () => {
    vi.resetModules();
    const idMap = new Map<string, FakeNode>();
    const rootRef: { current: FakeNode | null } = { current: null };
    const focusRef: { active: FakeNode | null } = { active: null };
    const root = makeFakeNode('div', idMap, rootRef, focusRef);
    root.id = 'root';
    root.isConnected = true;
    rootRef.current = root;

    const sessionData: Record<string, unknown> = {};
    const baseNow = Date.parse('2026-12-24T03:00:00.000Z');
    let nowMs = baseNow + 120_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const localData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        activeOrg: 'org-1',
        accounts: {
          'org-1': {
            orgId: 'org-1',
            orgSlug: 'demo-1',
            orgName: 'Demo 1',
            token: `crx_${'b'.repeat(43)}`,
            tokenId: 'tok-1',
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
          'org-2': {
            orgId: 'org-2',
            orgSlug: 'demo-2',
            orgName: 'Demo 2',
            token: `crx_${'c'.repeat(43)}`,
            tokenId: 'tok-2',
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
        },
        enabled: { meetings: true },
      },
      [RECORDING_KEY]: {
        meetingId: MEETING_ID,
        title: 'Họp báo giá',
        startedAt: baseNow,
        paused: true,
        elapsedMs: 12_000,
        orgId: 'org-1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
    };

    const appendedPayloads: Array<Record<string, unknown>> = [];

    vi.stubGlobal('document', {
      getElementById: (id: string) => (id === 'root' ? root : idMap.get(id) ?? null),
      createElement: (tag: string) => makeFakeNode(tag, idMap, rootRef, focusRef),
    });
    vi.stubGlobal('IDBKeyRange', {
      bound: (lower: unknown, upper: unknown) => ({ lower, upper }),
    });
    vi.stubGlobal('indexedDB', {
      databases: async () => [],
      open: () => {
        const db = {
          objectStoreNames: { contains: () => true },
          onversionchange: null as null | (() => void),
          close: () => undefined,
          transaction: () => ({
            oncomplete: null as null | (() => void),
            onerror: null as null | (() => void),
            onabort: null as null | (() => void),
            error: null as null | Error,
            objectStore: () => ({
              getAll: () => {
                const req = { result: [] as unknown[], onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
            }),
          }),
        };
        const openReq = { result: db, onsuccess: null as null | (() => void), onerror: null as null | (() => void), onupgradeneeded: null as null | (() => void) };
        queueMicrotask(() => openReq.onsuccess?.());
        return openReq;
      },
    });
    vi.stubGlobal('navigator', { language: 'vi', userAgent: 'Chrome', clipboard: { writeText: async () => undefined } });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/extension/me')) {
        const auth = new Headers(init?.headers).get('authorization');
        const isSecond = auth === `Bearer crx_${'c'.repeat(43)}`;
        return jsonResponse(200, {
          tokenId: isSecond ? 'tok-2' : 'tok-1',
          orgId: isSecond ? 'org-2' : 'org-1',
          orgSlug: isSecond ? 'demo-2' : 'demo-1',
          orgName: isSecond ? 'Demo 2' : 'Demo 1',
          scopes: ['meetings'],
          expiresAt: '2027-01-01T00:00:00.000Z',
          features: { meetings: true, agenda: false, notes: false },
        });
      }
      if (url.endsWith('/api/rpc/meetings/notesAppend')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> };
        appendedPayloads.push(parsed.json);
        return jsonResponse(200, {
          json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-24T03:00:12.000Z' },
        });
      }
      return jsonResponse(200, { json: {} });
    });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      runtime: {
        getManifest: () => ({ web_accessible_resources: [] }),
        getURL: (p: string) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p}`,
        sendMessage: async () => ({ ok: false, reason: 'idle' }),
      },
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in localData).map((k) => [k, localData[k]]));
          },
          set: async (items: Record<string, unknown>) => Object.assign(localData, items),
          remove: async (key: string) => {
            delete localData[key];
          },
        },
        session: makeSessionArea(sessionData),
      },
      permissions: { contains: async () => true, request: async () => true, remove: async () => true },
      tabs: { query: async () => [{ id: 1, url: 'https://meet.google.com/abc' }], create: async () => undefined },
    });

    try {
      await import('../src/popup.ts');
      await settle();

      const pricingChip = idMap.get('rec-tag-pricing')!;
      const statusEl = idMap.get('rec-note-status')!;
      // Advance wall clock further while paused: elapsedSeconds must stay frozen at 12s.
      nowMs = baseNow + 240_000;
      pricingChip.click();
      await settle();

      expect(appendedPayloads).toEqual([
        {
          meetingId: MEETING_ID,
          elapsedSeconds: 12,
          text: '[Giá/Chốt]',
        },
      ]);
      expect(statusEl.textContent).toBe('Đã đánh dấu [00:12] · Giá/Chốt');
      expect(sessionData[LIVE_NOTES_SESSION_KEY]).toBeDefined();

      // Org switch clears chrome.storage.session live notes.
      const orgSelect = idMap.get('org')!;
      orgSelect.value = 'org-2';
      for (const cb of orgSelect.listeners.get('change') ?? []) cb();
      await settle();
      expect(sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();

      // Re-seed session notes and verify sign-out clears chrome.storage.session too.
      sessionData[LIVE_NOTES_SESSION_KEY] = {
        meetingId: MEETING_ID,
        entries: [
          {
            elapsedSeconds: 12,
            stamp: '[00:12]',
            text: '[Giá/Chốt]',
            isBookmark: false,
            savedAt: '2026-12-24T03:00:12.000Z',
          },
        ],
      };
      idMap.get('sign-out')!.click();
      await settle();
      expect(sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();
    } finally {
      root.replaceChildren();
      nowSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
