// SPDX-License-Identifier: AGPL-3.0-only
// Pure Hermes-safe domain model for offline-first live moment markers (5+1 palette),
// quick scratchpad helpers, filterable live marker timeline, and 1-tap Undo/Remove during
// mobile meeting recording (issue #12747, Initiative 4H-3).

import { isUnicodeControlOrFormat, sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  appendPendingRecordingNote,
  countNotesBodyPoints,
  elapsedSecondsFromDurationMs,
  formatNoteTimestamp,
  formatQuickNoteLine,
  MOBILE_MOMENT_TAGS,
  NOTES_APPEND_TEXT_MAX,
  NOTES_BODY_MAX,
  sanitizeQuickNoteText,
  type MeetingLanguage,
  type PendingRecordingNote,
} from './recording-model.ts';

export const EXTRA_LIVE_MOMENT_TAGS = ['risk', 'question'] as const;
export type ExtraLiveMomentTag = (typeof EXTRA_LIVE_MOMENT_TAGS)[number];

export const LIVE_MOMENT_TAGS = [...MOBILE_MOMENT_TAGS, ...EXTRA_LIVE_MOMENT_TAGS] as const;
export type LiveMomentTag = (typeof LIVE_MOMENT_TAGS)[number];

export const SCRATCHPAD_HELPER_KINDS = ['bullet', 'todo', 'timestamp'] as const;
export type ScratchpadHelperKind = (typeof SCRATCHPAD_HELPER_KINDS)[number];

export const LIVE_NOTE_CATEGORIES = ['decision', 'pricing', 'action', 'risk', 'question', 'other'] as const;
export type LiveNoteCategory = (typeof LIVE_NOTE_CATEGORIES)[number];

export const LIVE_NOTE_FILTER_KEYS = ['all', ...LIVE_NOTE_CATEGORIES] as const;
export type LiveNoteFilterKey = (typeof LIVE_NOTE_FILTER_KEYS)[number];

export type LiveNotesLocale = 'vi' | 'en';

export interface LiveTimelineEntry {
  index: number;
  note: PendingRecordingNote;
  elapsedSeconds: number;
  timestampLabel: string;
  category: LiveNoteCategory;
  categoryLabel: string;
  cleanText: string;
  canonicalLine: string;
}

export interface RemovedPendingNoteRecord {
  index: number;
  note: PendingRecordingNote;
  removedAtMs: number;
}

export type AppendLiveMomentNoteResult =
  | {
      ok: true;
      notes: PendingRecordingNote[];
      note: PendingRecordingNote;
      totalPoints: number;
      includedDraft: boolean;
    }
  | { ok: false; reason: 'invalid_tag' | 'too_long' };

export type RemovePendingNoteResult =
  | {
      ok: true;
      notes: PendingRecordingNote[];
      removed: RemovedPendingNoteRecord;
    }
  | { ok: false };

export type RestorePendingNoteResult =
  | {
      ok: true;
      notes: PendingRecordingNote[];
      totalPoints: number;
    }
  | { ok: false; reason: 'none' | 'too_long' };

export const LIVE_NOTES_MESSAGES = {
  vi: {
    offlineStatusPill: 'Đã lưu trên máy · Tự động đồng bộ khi dừng ghi',
    offlineStatusError: 'Chưa lưu được trên máy · Hãy giữ màn hình mở đến khi dừng ghi',
    rehydratedNotice: 'Đã khôi phục ghi chú đang ghi từ bộ nhớ an toàn trên máy.',
    'tag.important': 'Quan trọng',
    'tag.action': 'Việc cần làm',
    'tag.decision': 'Quyết định',
    'tag.pricing': 'Giá/Chốt',
    'tag.risk': 'Rủi ro',
    'tag.question': 'Câu hỏi',
    'tag.other': 'Khác',
    tagA11y: 'Đánh dấu {tag} tại {time}',
    momentSaved: 'Đã lưu {tag} tại {time}',
    'helper.bullet': '• Bullet',
    'helper.bulletA11y': 'Chèn gạch đầu dòng vào ghi chú nhanh',
    'helper.todo': '☐ Việc',
    'helper.todoA11y': 'Chèn ô việc cần làm vào ghi chú nhanh',
    'helper.timestamp': '⏱ {time}',
    'helper.timestampA11y': 'Chèn mốc thời gian {time} vào ghi chú nhanh',
    'helper.limitReached': 'Ghi chú đã gần đủ {max} ký tự, không thể chèn thêm.',
    'filter.all': 'Tất cả ({count})',
    'filter.category': '{label} ({count})',
    'filter.a11y': 'Lọc ghi chú theo {label}, {count} mục',
    timelineHeading: 'Dòng thời gian đánh dấu',
    timelineEmptyFilter: 'Chưa có đánh dấu nào trong mục này.',
    removeButton: 'Xóa',
    removeButtonA11y: 'Xóa ghi chú {time} {summary}',
    undoButton: 'Hoàn tác',
    undoButtonA11y: 'Hoàn tác xóa ghi chú {time}',
    undoNotice: 'Đã xóa ghi chú {time}.',
    restoredNotice: 'Đã hoàn tác ghi chú {time}.',
    'recovery.heading': 'Ghi chú từ cuộc ghi bị gián đoạn',
    'recovery.summary': '{title} · {count} mốc ghi chú đã lưu',
    'recovery.draftSummary': '{title} · Có bản nháp ghi chú chưa lưu',
    'recovery.restoreButton': 'Giữ lại cho lần ghi mới',
    'recovery.restoreButtonA11y': 'Khôi phục {count} ghi chú đã lưu vào lần ghi mới',
    'recovery.discardButton': 'Xóa ghi chú đã lưu',
    'recovery.discardButtonA11y': 'Xóa ghi chú chưa lưu từ cuộc ghi bị gián đoạn',
    'recovery.attachedNotice': 'Đã gắn ghi chú đã lưu vào lần ghi tiếp theo.',
    'recovery.resolveBeforeStart': 'Hãy chọn giữ lại hoặc xóa ghi chú đã lưu trước khi bắt đầu ghi mới.',
    'recovery.loadError': 'Không đọc được ghi chú đã lưu trên máy. Hãy thử đọc lại trước khi ghi mới.',
    'recovery.retryButton': 'Thử đọc lại',
    'recovery.retryButtonA11y': 'Thử đọc lại ghi chú đã lưu từ bộ nhớ an toàn trên máy',
    'recovery.checkingBeforeStart': 'Đang kiểm tra ghi chú đã lưu trên máy...',
  },
  en: {
    offlineStatusPill: 'Saved on device · Auto-syncs when stopped',
    offlineStatusError: 'Could not save on device · Keep screen open until stopped',
    rehydratedNotice: 'Restored live recording notes from secure device storage.',
    'tag.important': 'Important',
    'tag.action': 'Action',
    'tag.decision': 'Decision',
    'tag.pricing': 'Pricing/Deal',
    'tag.risk': 'Risk',
    'tag.question': 'Question',
    'tag.other': 'Other',
    tagA11y: 'Mark {tag} at {time}',
    momentSaved: 'Saved {tag} at {time}',
    'helper.bullet': '• Bullet',
    'helper.bulletA11y': 'Insert bullet prefix into quick note',
    'helper.todo': '☐ Todo',
    'helper.todoA11y': 'Insert checklist prefix into quick note',
    'helper.timestamp': '⏱ {time}',
    'helper.timestampA11y': 'Insert timestamp {time} into quick note',
    'helper.limitReached': 'Note is near the {max}-character limit; cannot insert helper.',
    'filter.all': 'All ({count})',
    'filter.category': '{label} ({count})',
    'filter.a11y': 'Filter notes by {label}, {count} items',
    timelineHeading: 'Live marker timeline',
    timelineEmptyFilter: 'No markers in this category yet.',
    removeButton: 'Remove',
    removeButtonA11y: 'Remove note at {time} {summary}',
    undoButton: 'Undo',
    undoButtonA11y: 'Undo removing note at {time}',
    undoNotice: 'Removed note at {time}.',
    restoredNotice: 'Restored note at {time}.',
    'recovery.heading': 'Saved notes from interrupted recording',
    'recovery.summary': '{title} · {count} saved markers',
    'recovery.draftSummary': '{title} · Unsaved scratchpad draft',
    'recovery.restoreButton': 'Restore for next recording',
    'recovery.restoreButtonA11y': 'Restore {count} saved notes into next recording',
    'recovery.discardButton': 'Discard saved notes',
    'recovery.discardButtonA11y': 'Discard unsaved notes from interrupted recording',
    'recovery.attachedNotice': 'Attached saved notes to your next recording.',
    'recovery.resolveBeforeStart': 'Choose to restore or discard saved notes before starting a new recording.',
    'recovery.loadError': 'Could not read saved notes from device storage. Retry before starting a new recording.',
    'recovery.retryButton': 'Retry load',
    'recovery.retryButtonA11y': 'Retry loading saved notes from secure device storage',
    'recovery.checkingBeforeStart': 'Checking saved notes on device...',
  },
} as const;

export type LiveNotesMessageKey = keyof (typeof LIVE_NOTES_MESSAGES)['vi'];

const LIVE_MOMENT_TAG_SET = new Set<string>(LIVE_MOMENT_TAGS);
const EXTRA_LIVE_MOMENT_TAG_SET = new Set<string>(EXTRA_LIVE_MOMENT_TAGS);
const ENGLISH_LOCALE_RE = /^en(?:[-_][a-z0-9]{1,8})*$/i;

const LIVE_TAG_PREFIX_LABELS: Record<LiveNotesLocale, Record<LiveMomentTag, string>> = {
  vi: {
    important: 'Quan trọng',
    action: 'Việc cần làm',
    decision: 'Quyết định',
    pricing: 'Giá/Chốt',
    risk: 'Rủi ro',
    question: 'Câu hỏi',
  },
  en: {
    important: 'Important',
    action: 'Action',
    decision: 'Decision',
    pricing: 'Pricing/Deal',
    risk: 'Risk',
    question: 'Question',
  },
};

const KNOWN_LEADING_TAG_TO_CATEGORY = new Map<string, LiveNoteCategory>([
  ['quyết định', 'decision'],
  ['decision', 'decision'],
  ['giá/chốt', 'pricing'],
  ['pricing/deal', 'pricing'],
  ['pricing', 'pricing'],
  ['deal', 'pricing'],
  ['việc cần làm', 'action'],
  ['action', 'action'],
  ['action item', 'action'],
  ['rủi ro', 'risk'],
  ['risk', 'risk'],
  ['câu hỏi', 'question'],
  ['question', 'question'],
  ['quan trọng', 'other'],
  ['important', 'other'],
]);

const IMPORTANT_TAG_LABELS = new Set<string>(['quan trọng', 'important']);

export function resolveLiveNotesLocale(locale: unknown): LiveNotesLocale {
  if (typeof locale !== 'string') return 'vi';
  const cleaned = sanitizeHermesDisplayLine(locale);
  return ENGLISH_LOCALE_RE.test(cleaned) ? 'en' : 'vi';
}

export function liveNotesText(
  locale: unknown,
  key: LiveNotesMessageKey,
  vars?: Readonly<Record<string, string>>,
): string {
  const lang = resolveLiveNotesLocale(locale);
  let template: string = LIVE_NOTES_MESSAGES[lang][key];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      template = template.split(`{${k}}`).join(v);
    }
  }
  return template;
}

export function isLiveMomentTag(value: unknown): value is LiveMomentTag {
  return typeof value === 'string' && LIVE_MOMENT_TAG_SET.has(value);
}

export function isExtraLiveMomentTag(value: unknown): value is ExtraLiveMomentTag {
  return typeof value === 'string' && EXTRA_LIVE_MOMENT_TAG_SET.has(value);
}

export function isLiveNoteFilterKey(value: unknown): value is LiveNoteFilterKey {
  return typeof value === 'string' && (LIVE_NOTE_FILTER_KEYS as readonly string[]).includes(value);
}

export function liveMomentTagLabel(tag: LiveMomentTag, locale: unknown = 'vi'): string {
  const lang = resolveLiveNotesLocale(locale);
  return LIVE_TAG_PREFIX_LABELS[lang][tag];
}

export function formatLiveMomentTagPrefix(tag: LiveMomentTag, locale: unknown = 'vi'): string {
  if (!isLiveMomentTag(tag)) return '';
  return `[${liveMomentTagLabel(tag, locale)}]`;
}

export function liveNoteCategoryLabel(category: LiveNoteCategory, locale: unknown = 'vi'): string {
  switch (category) {
    case 'decision':
      return liveNotesText(locale, 'tag.decision');
    case 'pricing':
      return liveNotesText(locale, 'tag.pricing');
    case 'action':
      return liveNotesText(locale, 'tag.action');
    case 'risk':
      return liveNotesText(locale, 'tag.risk');
    case 'question':
      return liveNotesText(locale, 'tag.question');
    case 'other':
      return liveNotesText(locale, 'tag.other');
  }
}

export function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (typeof value !== 'string' || maxUnits <= 0 || value.length === 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return value.slice(0, end);
}

export function countCodePoints(value: string): number {
  if (typeof value !== 'string' || value.length === 0) return 0;
  return Array.from(value).length;
}

/**
 * Scrubs lone UTF-16 surrogates, C0/C1 controls, Unicode format/BiDi/tag/variation-selector
 * characters while preserving user-typed trailing spaces during live scratchpad editing.
 */
export function sanitizeLiveDraftText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (!isUnicodeControlOrFormat(cp)) {
            out += raw.slice(i, i + 2);
          }
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0b ||
      code === 0x0c ||
      code === 0x0d ||
      code === 0x85 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      out += ' ';
      continue;
    }
    if (isUnicodeControlOrFormat(code)) {
      continue;
    }
    out += raw.charAt(i);
  }
  return truncateUtf16Safe(out.normalize('NFC'), NOTES_APPEND_TEXT_MAX);
}

function normalizeTagInnerKey(rawInner: string): string {
  return rawInner.trim().toLowerCase().replace(/\s*\/\s*/g, '/');
}

function extractLeadingKnownTag(cleanedText: string): {
  tagKey: string | null;
  category: LiveNoteCategory | null;
  remainder: string;
} {
  let rest = cleanedText;
  let firstTagKey: string | null = null;
  let firstCategory: LiveNoteCategory | null = null;

  while (rest.startsWith('[')) {
    const closeIdx = rest.indexOf(']');
    if (closeIdx <= 1 || closeIdx > 40) break;
    const innerKey = normalizeTagInnerKey(rest.slice(1, closeIdx));
    const mapped = KNOWN_LEADING_TAG_TO_CATEGORY.get(innerKey);
    if (!mapped) break;
    const nextChar = rest.charAt(closeIdx + 1);
    if (nextChar !== '' && nextChar !== ' ') break;
    if (firstTagKey === null) {
      firstTagKey = innerKey;
      firstCategory = mapped;
    }
    rest = rest.slice(closeIdx + 1).trim();
  }

  return { tagKey: firstTagKey, category: firstCategory, remainder: rest };
}

/**
 * Strips any leading canonical or legacy live moment bracket tags from sanitized text
 * while keeping non-boundary words like `[Risk]y` intact.
 */
export function stripLeadingLiveMomentTags(rawText: string): string {
  const cleaned = sanitizeHermesDisplayLine(rawText);
  if (cleaned.length === 0) return '';
  return extractLeadingKnownTag(cleaned).remainder;
}

/**
 * Appends any of the 5+1 live moment markers (`important`, `action`, `decision`, `pricing`,
 * `risk`, `question`) onto `pendingNotes` while enforcing `NOTES_APPEND_TEXT_MAX` and
 * `NOTES_BODY_MAX` without mutating the input list.
 */
export function appendLiveMomentNote(
  notes: readonly PendingRecordingNote[],
  input: {
    durationMs: number;
    tag: LiveMomentTag;
    locale?: MeetingLanguage | LiveNotesLocale;
    draftText?: string;
  },
): AppendLiveMomentNoteResult {
  if (!input || typeof input !== 'object' || !isLiveMomentTag(input.tag)) {
    return { ok: false, reason: 'invalid_tag' };
  }
  const prefix = formatLiveMomentTagPrefix(input.tag, input.locale ?? 'vi');
  const cleanDraft = typeof input.draftText === 'string' ? sanitizeHermesDisplayLine(input.draftText) : '';
  const body = cleanDraft.length > 0 ? extractLeadingKnownTag(cleanDraft).remainder : '';
  const combined = body.length > 0 ? sanitizeQuickNoteText(`${prefix} ${body}`) : prefix;
  const result = appendPendingRecordingNote(notes, {
    durationMs: input.durationMs,
    text: combined,
  });
  if (!result.ok) {
    return { ok: false, reason: 'too_long' };
  }
  return {
    ok: true,
    notes: result.notes,
    note: result.note,
    totalPoints: result.totalPoints,
    includedDraft: cleanDraft.length > 0,
  };
}

export interface ApplyScratchpadHelperResult {
  draft: string;
  overflowed: boolean;
}

/**
 * Applies a 1-tap quick scratchpad helper (`bullet` -> `- `, `todo` -> `- [ ] `,
 * `timestamp` -> `[mm:ss] `) while keeping output Hermes-safe and bounded by
 * `NOTES_APPEND_TEXT_MAX` (500 UTF-16 code units). If inserting the helper would
 * exceed the limit, returns the sanitized draft unchanged with `overflowed: true`
 * rather than silently deleting the user's trailing text.
 */
export function applyScratchpadHelperWithStatus(
  draft: string,
  kind: ScratchpadHelperKind,
  durationMs: number,
): ApplyScratchpadHelperResult {
  const cleaned = sanitizeLiveDraftText(typeof draft === 'string' ? draft : '');
  const trimmedStart = cleaned.replace(/^\s+/, '');

  if (kind === 'bullet') {
    if (trimmedStart.length === 0) return { draft: '- ', overflowed: false };
    if (trimmedStart.startsWith('- [ ] ')) {
      return { draft: `- ${trimmedStart.slice(6)}`, overflowed: false };
    }
    if (trimmedStart.startsWith('- ')) {
      return { draft: trimmedStart, overflowed: false };
    }
    const next = `- ${trimmedStart}`;
    if (next.length > NOTES_APPEND_TEXT_MAX) {
      return { draft: cleaned, overflowed: true };
    }
    return { draft: next, overflowed: false };
  }

  if (kind === 'todo') {
    if (trimmedStart.length === 0) return { draft: '- [ ] ', overflowed: false };
    if (trimmedStart.startsWith('- [ ] ')) {
      return { draft: trimmedStart, overflowed: false };
    }
    const next = trimmedStart.startsWith('- ')
      ? `- [ ] ${trimmedStart.slice(2)}`
      : `- [ ] ${trimmedStart}`;
    if (next.length > NOTES_APPEND_TEXT_MAX) {
      return { draft: cleaned, overflowed: true };
    }
    return { draft: next, overflowed: false };
  }

  // kind === 'timestamp'
  const stamp = formatNoteTimestamp(elapsedSecondsFromDurationMs(durationMs));
  const trimmedEnd = cleaned.replace(/\s+$/, '');
  if (trimmedEnd.length === 0) {
    return { draft: `${stamp} `, overflowed: false };
  }
  if (trimmedEnd.endsWith(stamp)) {
    const withSpace = `${trimmedEnd} `;
    return {
      draft: withSpace.length <= NOTES_APPEND_TEXT_MAX ? withSpace : trimmedEnd,
      overflowed: false,
    };
  }
  const withTrailingSpace = `${trimmedEnd} ${stamp} `;
  if (withTrailingSpace.length <= NOTES_APPEND_TEXT_MAX) {
    return { draft: withTrailingSpace, overflowed: false };
  }
  const withoutTrailingSpace = `${trimmedEnd} ${stamp}`;
  if (withoutTrailingSpace.length <= NOTES_APPEND_TEXT_MAX) {
    return { draft: withoutTrailingSpace, overflowed: false };
  }
  return { draft: cleaned, overflowed: true };
}

/**
 * Convenience wrapper returning the updated draft string (unchanged when the helper
 * would exceed `NOTES_APPEND_TEXT_MAX`, never silently deleting user text).
 */
export function applyScratchpadHelper(
  draft: string,
  kind: ScratchpadHelperKind,
  durationMs: number,
): string {
  return applyScratchpadHelperWithStatus(draft, kind, durationMs).draft;
}

/**
 * Classifies a pending note into one of the 6 timeline filter categories so that
 * the sum of all 6 category counts always equals `pendingNotes.length`.
 */
export function categorizePendingNote(note: PendingRecordingNote): LiveNoteCategory {
  if (!note || typeof note !== 'object' || typeof note.text !== 'string') {
    return 'other';
  }
  const cleaned = sanitizeHermesDisplayLine(note.text);
  if (cleaned.length === 0) return 'other';
  const extracted = extractLeadingKnownTag(cleaned);
  if (extracted.category !== null) {
    return extracted.category;
  }
  if (cleaned.startsWith('- [ ] ') || cleaned === '- [ ]') {
    return 'action';
  }
  return 'other';
}

export function parseLiveTimelineEntry(
  note: PendingRecordingNote,
  index: number,
  locale: unknown = 'vi',
): LiveTimelineEntry {
  const safeElapsed =
    note && typeof note === 'object' && typeof note.elapsedSeconds === 'number' && Number.isFinite(note.elapsedSeconds)
      ? Math.max(0, Math.floor(note.elapsedSeconds))
      : 0;
  const cleaned = note && typeof note === 'object' && typeof note.text === 'string'
    ? sanitizeHermesDisplayLine(note.text)
    : '';
  const extracted = extractLeadingKnownTag(cleaned);
  const category = categorizePendingNote(note);
  const isImportantTag = extracted.tagKey !== null && IMPORTANT_TAG_LABELS.has(extracted.tagKey);
  const categoryLabel = isImportantTag
    ? liveNotesText(locale, 'tag.important')
    : liveNoteCategoryLabel(category, locale);
  const cleanText =
    cleaned.length === 0
      ? '★'
      : extracted.tagKey !== null
        ? extracted.remainder
        : cleaned;
  return {
    index,
    note,
    elapsedSeconds: safeElapsed,
    timestampLabel: formatNoteTimestamp(safeElapsed),
    category,
    categoryLabel,
    cleanText,
    canonicalLine: formatQuickNoteLine(safeElapsed, note?.text),
  };
}

export function buildLiveTimelineEntries(
  notes: readonly PendingRecordingNote[],
  locale: unknown = 'vi',
): LiveTimelineEntry[] {
  if (!Array.isArray(notes) || notes.length === 0) return [];
  const entries: LiveTimelineEntry[] = [];
  for (let i = 0; i < notes.length; i += 1) {
    const note = notes[i];
    if (!note || typeof note !== 'object') continue;
    entries.push(parseLiveTimelineEntry(note, i, locale));
  }
  return entries;
}

export function countLiveTimelineCategories(
  notes: readonly PendingRecordingNote[],
): Record<LiveNoteFilterKey, number> {
  const counts: Record<LiveNoteFilterKey, number> = {
    all: 0,
    decision: 0,
    pricing: 0,
    action: 0,
    risk: 0,
    question: 0,
    other: 0,
  };
  if (!Array.isArray(notes) || notes.length === 0) return counts;
  for (let i = 0; i < notes.length; i += 1) {
    const note = notes[i];
    if (!note || typeof note !== 'object') continue;
    const cat = categorizePendingNote(note);
    counts.all += 1;
    counts[cat] += 1;
  }
  return counts;
}

export function filterLiveTimelineEntries(
  entries: readonly LiveTimelineEntry[],
  filter: LiveNoteFilterKey,
): LiveTimelineEntry[] {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  if (filter === 'all' || !isLiveNoteFilterKey(filter)) {
    return [...entries];
  }
  return entries.filter((entry) => entry.category === filter);
}

/**
 * Purely removes a pending note by its original index in `pendingNotes` and returns
 * a cloned undo record so 1-tap Undo can restore it to the exact position.
 */
export function removePendingNoteAt(
  notes: readonly PendingRecordingNote[],
  index: number,
  nowMs = Date.now(),
): RemovePendingNoteResult {
  if (!Array.isArray(notes) || !Number.isInteger(index) || index < 0 || index >= notes.length) {
    return { ok: false };
  }
  const target = notes[index];
  if (!target || typeof target !== 'object') {
    return { ok: false };
  }
  const clonedTarget: PendingRecordingNote =
    typeof target.text === 'string'
      ? { elapsedSeconds: target.elapsedSeconds, text: target.text }
      : { elapsedSeconds: target.elapsedSeconds };
  const next = [...notes.slice(0, index), ...notes.slice(index + 1)];
  return {
    ok: true,
    notes: next,
    removed: {
      index,
      note: clonedTarget,
      removedAtMs: typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs >= 0 ? nowMs : 0,
    },
  };
}

/**
 * Purely restores a previously removed pending note at its original index (clamped to bounds),
 * failing closed with `'too_long'` if subsequent edits would cause `NOTES_BODY_MAX` overflow.
 */
export function restoreRemovedPendingNote(
  notes: readonly PendingRecordingNote[],
  removed: RemovedPendingNoteRecord | null | undefined,
): RestorePendingNoteResult {
  if (!removed || typeof removed !== 'object' || !removed.note || typeof removed.note !== 'object') {
    return { ok: false, reason: 'none' };
  }
  const safeNotes = Array.isArray(notes) ? notes : [];
  const insertAt = Number.isInteger(removed.index)
    ? Math.max(0, Math.min(removed.index, safeNotes.length))
    : safeNotes.length;
  const clonedNote: PendingRecordingNote =
    typeof removed.note.text === 'string'
      ? { elapsedSeconds: removed.note.elapsedSeconds, text: removed.note.text }
      : { elapsedSeconds: removed.note.elapsedSeconds };
  const next = [...safeNotes.slice(0, insertAt), clonedNote, ...safeNotes.slice(insertAt)];
  const totalPoints = countNotesBodyPoints(next);
  if (totalPoints > NOTES_BODY_MAX) {
    return { ok: false, reason: 'too_long' };
  }
  return { ok: true, notes: next, totalPoints };
}
