// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers for Granola-style Live Parallel Notes & Instant Template/Playbook Switcher (#12746):
// non-destructive heading merging with VI/EN diacritic-folded deduplication, cursor/surrogate-safe quick
// formatting (- [ ] , - , ## ), deterministic auto-save status state machine, and 4H-1 live marker event
// rebase logic. Zero RPCs; 100% functional with AI off.
import {
  MEETING_SUMMARY_TEMPLATES,
  NOTES_BODY_MAX,
  SUMMARY_TEMPLATE_SECTIONS,
  type BuiltInSummaryTemplate,
} from '@ludy/kernel-contract';
import {
  buildMeetingPlaybooksStorageKey,
  getMeetingPlaybooksCopy,
  resolvePlaybookLocale,
  sanitizePlaybookScopeSegment,
  type MeetingPlaybook,
  type PlaybookLocale,
} from './meeting-playbooks.ts';
import { countCodePoints } from './meeting-record-workbench.ts';
import { foldWord } from './search-fold.ts';

export const MEETING_LIVE_MARKER_APPENDED_EVENT = 'ludy:meeting-live-marker-appended' as const;

export const QUICK_FORMAT_ACTIONS = ['todo', 'bullet', 'heading'] as const;
export type QuickFormatAction = (typeof QUICK_FORMAT_ACTIONS)[number];

export type AutoSaveStatusKind = 'idle' | 'saving' | 'saved' | 'unsaved' | 'error' | 'stale';

export interface MeetingLiveMarkerAppendedDetail {
  readonly meetingId: string;
  readonly line: string;
  readonly updatedAt: string | null;
  readonly previousUpdatedAt?: string | null | undefined;
}

export interface ApplyLiveMarkerResult {
  readonly text: string;
  readonly basedOn: string | null;
  readonly appended: boolean;
  readonly exceeded: boolean;
  readonly staleConflict: boolean;
}

export type MergeHeadingsResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly cursor: number;
      readonly addedCount: number;
      readonly addedHeadings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: 'too_long' | 'no_headings';
      readonly text: string;
    };

export type QuickFormatResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly cursor: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'too_long';
    };

export interface AutoSaveStatusInput {
  readonly isSaving: boolean;
  readonly isStale: boolean;
  readonly hasError: boolean;
  readonly isDirty: boolean;
  readonly lastSavedAt: string | null;
  readonly hasSavedNotice: boolean;
}

export type LiveSwitcherSelection =
  | {
      readonly kind: 'template';
      readonly template: BuiltInSummaryTemplate;
      readonly playbook: null;
    }
  | {
      readonly kind: 'playbook';
      readonly template: BuiltInSummaryTemplate;
      readonly playbook: MeetingPlaybook;
    };

export interface LiveParallelNotesCopy {
  readonly switcherLabel: string;
  readonly switcherTemplatePrefix: string;
  readonly switcherBuiltInPrefix: string;
  readonly switcherCustomPrefix: string;
  readonly switcherOrgCustomOption: string;
  readonly switcherUpdating: string;
  readonly switcherSwitched: (label: string) => string;
  readonly switcherFailedPrefix: string;
  readonly insertHeadingsButton: string;
  readonly insertHeadingsAria: (label: string) => string;
  readonly headingsAdded: (count: number) => string;
  readonly headingsAllPresent: string;
  readonly headingsNoneAvailable: string;
  readonly headingsLimitReached: (max: number) => string;
  readonly toolbarAriaLabel: string;
  readonly formatTodoLabel: string;
  readonly formatTodoAria: string;
  readonly formatBulletLabel: string;
  readonly formatBulletAria: string;
  readonly formatHeadingLabel: string;
  readonly formatHeadingAria: string;
  readonly autoSaveIdle: string;
  readonly autoSaveSaving: string;
  readonly autoSaveSaved: (clock: string | null) => string;
  readonly autoSaveUnsaved: string;
  readonly autoSaveError: string;
  readonly autoSaveRetry: string;
  readonly autoSaveStale: string;
  readonly handoffFooter: (activeLabel: string) => string;
  readonly templateNames: Record<BuiltInSummaryTemplate, string>;
}

const DEFAULT_GENERAL_HEADINGS: Readonly<Record<PlaybookLocale, readonly string[]>> = {
  vi: Object.freeze(['Ý chính', 'Quyết định', 'Việc cần làm']),
  en: Object.freeze(['Key takeaways', 'Decisions', 'Action items']),
};

const EN_TEMPLATE_SECTION_TITLES: Readonly<Record<BuiltInSummaryTemplate, Readonly<Record<string, string>>>> = {
  general: {},
  briefing: {
    progress: 'Results since the last meeting',
    issues: 'Problems and blockers',
    plan: 'Plan for the next period',
    requests: 'Requests and proposals',
  },
  customer: {
    needs: 'What the customer needs',
    discussed: 'What was discussed',
    feedback: 'Customer feedback and concerns',
    next_steps: 'Agreed next steps',
  },
  supplier: {
    supply: 'Supply status',
    terms: 'Prices and terms',
    issues: 'Problems and complaints',
    commitments: 'Supplier commitments',
  },
  one_on_one: {
    updates: 'Work updates',
    feedback: 'Feedback',
    support: 'Difficulties and support needed',
    goals: 'Next goals',
  },
};

export const LIVE_PARALLEL_NOTES_COPY: Readonly<Record<PlaybookLocale, LiveParallelNotesCopy>> = {
  vi: {
    switcherLabel: 'Mẫu biên bản & Playbook',
    switcherTemplatePrefix: 'Mẫu',
    switcherBuiltInPrefix: 'Playbook',
    switcherCustomPrefix: 'Playbook riêng',
    switcherOrgCustomOption: 'Mẫu của tổ chức',
    switcherUpdating: 'Đang cập nhật mẫu...',
    switcherSwitched: (label) => `Đã chuyển sang ${label}.`,
    switcherFailedPrefix: 'Không đổi được mẫu biên bản:',
    insertHeadingsButton: 'Chèn khung mục',
    insertHeadingsAria: (label) => `Chèn khung mục ghi chú theo ${label}`,
    headingsAdded: (count) => `Đã thêm ${count} mục`,
    headingsAllPresent: 'Tất cả các mục đã có trong ghi chú',
    headingsNoneAvailable: 'Mẫu hiện tại không có mục định sẵn.',
    headingsLimitReached: (max) => `Không đủ chỗ để chèn thêm mục (tối đa ${max} ký tự).`,
    toolbarAriaLabel: 'Định dạng nhanh ghi chú',
    formatTodoLabel: '☐ Việc cần làm',
    formatTodoAria: 'Chèn hoặc tắt dòng việc cần làm (- [ ] )',
    formatBulletLabel: '• Gạch đầu dòng',
    formatBulletAria: 'Chèn hoặc tắt gạch đầu dòng (- )',
    formatHeadingLabel: '# Tiêu đề mục',
    formatHeadingAria: 'Chèn tiêu đề mục mới (## )',
    autoSaveIdle: 'Tự động lưu',
    autoSaveSaving: 'Đang lưu...',
    autoSaveSaved: (clock) => (clock ? `Đã lưu · ${clock}` : 'Đã lưu'),
    autoSaveUnsaved: 'Chưa lưu',
    autoSaveError: 'Lưu lỗi',
    autoSaveRetry: 'Thử lưu lại',
    autoSaveStale: 'Có thay đổi mới',
    handoffFooter: (activeLabel) =>
      `Khi dừng ghi, ghi chú tự động lưu và dùng để sắp xếp biên bản theo "${activeLabel}". Hoạt động đầy đủ cả khi tắt AI.`,
    templateNames: getMeetingPlaybooksCopy('vi').templateNames,
  },
  en: {
    switcherLabel: 'Minutes template & Playbook',
    switcherTemplatePrefix: 'Template',
    switcherBuiltInPrefix: 'Playbook',
    switcherCustomPrefix: 'Custom playbook',
    switcherOrgCustomOption: 'Organization template',
    switcherUpdating: 'Updating template...',
    switcherSwitched: (label) => `Switched to ${label}.`,
    switcherFailedPrefix: 'Could not update minutes template:',
    insertHeadingsButton: 'Insert headings',
    insertHeadingsAria: (label) => `Insert note headings for ${label}`,
    headingsAdded: (count) => `Inserted ${count} headings`,
    headingsAllPresent: 'All headings are already in your notes',
    headingsNoneAvailable: 'The current template has no preset headings.',
    headingsLimitReached: (max) => `Not enough space to insert headings (max ${max} characters).`,
    toolbarAriaLabel: 'Quick note formatting',
    formatTodoLabel: '☐ To-do',
    formatTodoAria: 'Insert or toggle a checklist item (- [ ] )',
    formatBulletLabel: '• Bullet',
    formatBulletAria: 'Insert or toggle a bullet item (- )',
    formatHeadingLabel: '# Heading',
    formatHeadingAria: 'Insert a new section heading (## )',
    autoSaveIdle: 'Auto-save ready',
    autoSaveSaving: 'Saving...',
    autoSaveSaved: (clock) => (clock ? `Saved · ${clock}` : 'Saved'),
    autoSaveUnsaved: 'Unsaved',
    autoSaveError: 'Save failed',
    autoSaveRetry: 'Retry save',
    autoSaveStale: 'New changes available',
    handoffFooter: (activeLabel) =>
      `When you stop recording, notes flush automatically to structure post-meeting minutes with "${activeLabel}". Works with AI off.`,
    templateNames: getMeetingPlaybooksCopy('en').templateNames,
  },
};

export function resolveLiveParallelNotesLocale(rawLocale: string | null | undefined): PlaybookLocale {
  return resolvePlaybookLocale(rawLocale);
}

export function getLiveParallelNotesCopy(locale: PlaybookLocale): LiveParallelNotesCopy {
  return LIVE_PARALLEL_NOTES_COPY[locale];
}

function isStrippedCodePoint(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0xd800 && code <= 0xdfff) ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

function stripUnsafeChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const unit = raw.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = i + 1 < raw.length ? raw.charCodeAt(i + 1) : -1;
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        if (!isStrippedCodePoint(cp)) {
          out += raw.slice(i, i + 2);
        }
        i += 1;
      }
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) continue;
    if (!isStrippedCodePoint(unit)) out += raw[i];
  }
  return out;
}

/** Sanitizes a single live note line or marker (strips invisible, bidi, control, tag, and lone-surrogate chars). */
export function sanitizeLiveNoteLine(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return stripUnsafeChars(raw.replace(/[\t\r\n]+/g, ' '))
    .normalize('NFC')
    .replace(/\u2014/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Sanitizes a section heading label before inserting as `## <Heading>`. */
export function sanitizeLiveNoteHeading(raw: unknown): string {
  const cleaned = sanitizeLiveNoteLine(raw)
    .replace(/^#+\s*/, '')
    .replace(/\s*#+$/, '')
    .trim();
  return cleaned;
}

/**
 * Normalizes a note line or heading for idempotent deduplication across Vietnamese/English diacritics,
 * case, Markdown heading prefixes (`## Heading` vs plain `Heading`), and punctuation.
 */
export function normalizeHeadingKey(raw: string): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = sanitizeLiveNoteLine(raw)
    .replace(/^#+\s*/, '')
    .replace(/\s*#+$/, '');
  if (cleaned === '') return '';
  return foldWord(cleaned)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Resolves the heading list for the active playbook or built-in minutes template in the active locale. */
export function resolveTargetHeadings(params: {
  readonly template: BuiltInSummaryTemplate;
  readonly playbook: MeetingPlaybook | null;
  readonly locale: PlaybookLocale;
  readonly resolveSectionTitle?: ((template: BuiltInSummaryTemplate, key: string) => string) | undefined;
}): string[] {
  const sections = SUMMARY_TEMPLATE_SECTIONS[params.template];
  const rawList =
    params.playbook && params.playbook.headings.length > 0
      ? params.playbook.headings
      : sections.length > 0
        ? sections.map((s) => {
            const customTitle = params.resolveSectionTitle?.(params.template, s.key);
            if (typeof customTitle === 'string' && customTitle.trim() !== '') return customTitle;
            if (params.locale === 'en') {
              return EN_TEMPLATE_SECTION_TITLES[params.template][s.key] ?? s.title;
            }
            return s.title;
          })
        : DEFAULT_GENERAL_HEADINGS[params.locale];

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    const clean = sanitizeLiveNoteHeading(item);
    if (clean === '') continue;
    const key = normalizeHeadingKey(clean);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/**
 * Non-destructively merges missing template/playbook headings into `currentText` as `## <Heading>\n- `.
 * Never overwrites or deletes existing text; deduplicates existing headings across VI/EN diacritics
 * and Markdown prefix styles; strictly enforces `countCodePoints(next) <= maxCodePoints`.
 */
export function mergeTemplateHeadings(
  currentText: string,
  headings: readonly string[],
  maxCodePoints: number = NOTES_BODY_MAX,
): MergeHeadingsResult {
  const safeText = typeof currentText === 'string' ? currentText : '';
  const safeMax =
    typeof maxCodePoints === 'number' && Number.isFinite(maxCodePoints)
      ? Math.max(0, Math.floor(maxCodePoints))
      : NOTES_BODY_MAX;

  const targetHeadings: string[] = [];
  const targetKeys = new Set<string>();
  for (const raw of headings) {
    const clean = sanitizeLiveNoteHeading(raw);
    if (clean === '') continue;
    const key = normalizeHeadingKey(clean);
    if (key === '' || targetKeys.has(key)) continue;
    targetKeys.add(key);
    targetHeadings.push(clean);
  }

  if (targetHeadings.length === 0) {
    return { ok: false, reason: 'no_headings', text: safeText };
  }

  // O(n) single pass over existing lines.
  const existingKeys = new Set<string>();
  if (safeText !== '') {
    for (const line of safeText.split(/\r?\n/)) {
      const key = normalizeHeadingKey(line);
      if (key !== '') existingKeys.add(key);
    }
  }

  const missingHeadings = targetHeadings.filter((heading) => !existingKeys.has(normalizeHeadingKey(heading)));
  if (missingHeadings.length === 0) {
    return {
      ok: true,
      text: safeText,
      cursor: safeText.length,
      addedCount: 0,
      addedHeadings: [],
    };
  }

  const block = missingHeadings.map((heading) => `## ${heading}\n- `).join('\n\n');
  let prefix = '';
  let separator = '';
  if (safeText.trim() !== '') {
    prefix = safeText;
    if (safeText.endsWith('\n\n')) separator = '';
    else if (safeText.endsWith('\n')) separator = '\n';
    else separator = '\n\n';
  }

  const next = `${prefix}${separator}${block}`;
  if (countCodePoints(next) > safeMax) {
    return { ok: false, reason: 'too_long', text: safeText };
  }

  const firstSectionLen = `## ${missingHeadings[0]}\n- `.length;
  const cursor = prefix.length + separator.length + firstSectionLen;
  return {
    ok: true,
    text: next,
    cursor,
    addedCount: missingHeadings.length,
    addedHeadings: missingHeadings,
  };
}

function isInsideSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const curr = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

function normalizeSelectionIndex(text: string, raw: number | null | undefined, fallback: number): number {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : fallback;
  const clamped = Math.max(0, Math.min(value, text.length));
  return isInsideSurrogatePair(text, clamped) ? clamped - 1 : clamped;
}

const TODO_PREFIX_RE = /^- \[[ xX]\](?: |$)/;
const BULLET_PREFIX_RE = /^-(?: |$)/;

/**
 * Applies Granola-style quick formatting at the current cursor/selection:
 * - `'todo'`: inserts or toggles `- [ ] ` at current line start (converts `- ` to `- [ ] `)
 * - `'bullet'`: inserts or toggles `- ` at current line start (converts `- [ ] ` to `- `)
 * - `'heading'`: inserts `## ` on a fresh line (or current empty line)
 * Surrogate-pair safe and strictly guarded by `maxCodePoints` (`NOTES_BODY_MAX`).
 */
export function applyQuickNoteFormat(
  text: string,
  action: QuickFormatAction,
  selectionStart?: number | null,
  selectionEnd?: number | null,
  maxCodePoints: number = NOTES_BODY_MAX,
): QuickFormatResult {
  const safeText = typeof text === 'string' ? text : '';
  const safeMax =
    typeof maxCodePoints === 'number' && Number.isFinite(maxCodePoints)
      ? Math.max(0, Math.floor(maxCodePoints))
      : NOTES_BODY_MAX;

  const hasStart = typeof selectionStart === 'number' && Number.isFinite(selectionStart);
  const hasEnd = typeof selectionEnd === 'number' && Number.isFinite(selectionEnd);
  const start = hasStart
    ? normalizeSelectionIndex(safeText, selectionStart, safeText.length)
    : hasEnd
      ? normalizeSelectionIndex(safeText, selectionEnd, safeText.length)
      : safeText.length;
  const end = hasEnd ? normalizeSelectionIndex(safeText, selectionEnd, start) : start;
  const from = Math.min(start, end);
  const to = Math.max(start, end);

  if (action === 'heading') {
    const lineStart = from === 0 ? 0 : safeText.lastIndexOf('\n', from - 1) + 1;
    const nextNl = safeText.indexOf('\n', from);
    const lineEnd = nextNl === -1 ? safeText.length : nextNl;
    const currentLine = safeText.slice(lineStart, lineEnd);

    // If the cursor sits on an empty heading line (`##` or `## `), keep it as `## ` cleanly.
    if (from === to && /^##\s*$/.test(currentLine)) {
      const replacement = '## ';
      const next = `${safeText.slice(0, lineStart)}${replacement}${safeText.slice(lineEnd)}`;
      if (countCodePoints(next) > safeMax) return { ok: false, reason: 'too_long' };
      return { ok: true, text: next, cursor: lineStart + replacement.length };
    }

    const before = safeText.slice(0, from);
    // Preserve any non-empty selection instead of deleting it when inserting a heading prefix.
    const after = safeText.slice(from);
    const prefix = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
    const insertion = `${prefix}## `;
    const next = `${before}${insertion}${after}`;
    if (countCodePoints(next) > safeMax) return { ok: false, reason: 'too_long' };
    return { ok: true, text: next, cursor: before.length + insertion.length };
  }

  const lineStart = from === 0 ? 0 : safeText.lastIndexOf('\n', from - 1) + 1;
  const nextNl = safeText.indexOf('\n', from);
  const lineEnd = nextNl === -1 ? safeText.length : nextNl;
  const line = safeText.slice(lineStart, lineEnd);
  const indent = /^[ \t]*/.exec(line)?.[0] ?? '';
  const contentOffset = lineStart + indent.length;
  const rest = line.slice(indent.length);

  let nextLine = line;
  let nextCursor = from;
  const todoMatch = TODO_PREFIX_RE.exec(rest);
  const bulletMatch = todoMatch ? null : BULLET_PREFIX_RE.exec(rest);

  if (action === 'todo') {
    if (todoMatch) {
      const len = todoMatch[0].length;
      nextLine = `${indent}${rest.slice(len)}`;
      nextCursor = Math.max(contentOffset, from - len);
    } else if (bulletMatch) {
      const len = bulletMatch[0].length;
      nextLine = `${indent}- [ ] ${rest.slice(len)}`;
      nextCursor = from <= contentOffset + len ? contentOffset + 6 : from + (6 - len);
    } else {
      nextLine = `${indent}- [ ] ${rest}`;
      nextCursor = from < contentOffset ? contentOffset + 6 : from + 6;
    }
  } else {
    if (todoMatch) {
      const len = todoMatch[0].length;
      nextLine = `${indent}- ${rest.slice(len)}`;
      nextCursor = from <= contentOffset + len ? contentOffset + 2 : from + (2 - len);
    } else if (bulletMatch) {
      const len = bulletMatch[0].length;
      nextLine = `${indent}${rest.slice(len)}`;
      nextCursor = Math.max(contentOffset, from - len);
    } else {
      nextLine = `${indent}- ${rest}`;
      nextCursor = from < contentOffset ? contentOffset + 2 : from + 2;
    }
  }

  const next = `${safeText.slice(0, lineStart)}${nextLine}${safeText.slice(lineEnd)}`;
  if (countCodePoints(next) > safeMax) return { ok: false, reason: 'too_long' };
  const clampedCursor = Math.max(0, Math.min(nextCursor, next.length));
  return { ok: true, text: next, cursor: clampedCursor };
}

/** Deterministic state machine for the live scratchpad auto-save status pill. */
export function resolveAutoSaveStatus(input: AutoSaveStatusInput): AutoSaveStatusKind {
  if (input.isStale) return 'stale';
  if (input.isSaving) return 'saving';
  if (input.hasError) return 'error';
  if (input.isDirty) return 'unsaved';
  if (input.lastSavedAt !== null || input.hasSavedNotice) return 'saved';
  return 'idle';
}

/** Formats an ISO timestamp as 24-hour `HH:mm` for the auto-save pill, returning null when invalid. */
export function formatAutoSaveClock(iso: string | null | undefined, locale: PlaybookLocale): string | null {
  if (typeof iso !== 'string' || iso.trim() === '') return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  try {
    return new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(ms));
  } catch {
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }
}

/** Validates and sanitizes the `detail` payload of `'ludy:meeting-live-marker-appended'` (4H-1 interop). */
export function parseLiveMarkerAppendedDetail(raw: unknown): MeetingLiveMarkerAppendedDetail | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.meetingId !== 'string') return null;
  const meetingId = sanitizeLiveNoteLine(record.meetingId);
  if (meetingId === '') return null;
  const line = sanitizeLiveNoteLine(record.line);
  if (line === '') return null;
  const rawUpdatedAt = record.updatedAt;
  const updatedAt =
    typeof rawUpdatedAt === 'string' && rawUpdatedAt.trim() !== ''
      ? rawUpdatedAt.trim()
      : null;
  if (Object.hasOwn(record, 'previousUpdatedAt')) {
    const rawPrev = record.previousUpdatedAt;
    const previousUpdatedAt =
      typeof rawPrev === 'string' && rawPrev.trim() !== '' ? rawPrev.trim() : null;
    return { meetingId, line, updatedAt, previousUpdatedAt };
  }
  return { meetingId, line, updatedAt };
}

/**
 * Cleanly appends a 4H-1 live marker line if not already present and rebases `basedOn` to `detail.updatedAt`
 * so subsequent scratchpad autosaves do not hit false `NOTES_STALE`.
 * When `detail.previousUpdatedAt` is supplied and differs from `currentBasedOn`, refuses to rebase over an
 * unseen concurrent edit and flags `staleConflict: true`. Refuses silently truncating past `maxCodePoints`
 * and preserves the prior `basedOn` when length limit prevents appending.
 */
export function applyLiveMarkerAppendedEvent(params: {
  readonly currentText: string;
  readonly currentBasedOn: string | null;
  readonly detail: MeetingLiveMarkerAppendedDetail;
  readonly maxCodePoints?: number | undefined;
}): ApplyLiveMarkerResult {
  const safeText = typeof params.currentText === 'string' ? params.currentText : '';
  const safeMax =
    typeof params.maxCodePoints === 'number' && Number.isFinite(params.maxCodePoints)
      ? Math.max(0, Math.floor(params.maxCodePoints))
      : NOTES_BODY_MAX;
  if (
    params.detail.previousUpdatedAt !== undefined &&
    params.detail.previousUpdatedAt !== params.currentBasedOn
  ) {
    return {
      text: safeText,
      basedOn: params.currentBasedOn,
      appended: false,
      exceeded: false,
      staleConflict: true,
    };
  }
  const cleanLine = sanitizeLiveNoteLine(params.detail.line);
  const rebasedStamp = params.detail.updatedAt ?? params.currentBasedOn;

  if (cleanLine === '') {
    return { text: safeText, basedOn: rebasedStamp, appended: false, exceeded: false, staleConflict: false };
  }

  // O(n) check whether this exact marker line is already present.
  if (safeText !== '') {
    for (const existing of safeText.split(/\r?\n/)) {
      if (sanitizeLiveNoteLine(existing) === cleanLine) {
        return { text: safeText, basedOn: rebasedStamp, appended: false, exceeded: false, staleConflict: false };
      }
    }
  }

  let next = cleanLine;
  if (safeText.trim() !== '') {
    next = safeText.endsWith('\n') ? `${safeText}${cleanLine}` : `${safeText}\n${cleanLine}`;
  }

  if (countCodePoints(next) > safeMax) {
    // Keep prior basedOn so server-side NOTES_STALE protection stays intact when local append could not fit.
    return { text: safeText, basedOn: params.currentBasedOn, appended: false, exceeded: true, staleConflict: false };
  }

  return { text: next, basedOn: rebasedStamp, appended: true, exceeded: false, staleConflict: false };
}

interface LiveRecordingTemplateEntry {
  readonly scopeKey: string;
  readonly template: BuiltInSummaryTemplate;
  readonly token: number;
  readonly pending: boolean;
}

let liveRecordingTemplateSeq = 0;
let liveRecordingTemplateEntry: LiveRecordingTemplateEntry | null = null;
const liveRecordingTemplateListeners = new Set<() => void>();

function notifyLiveRecordingTemplateListeners(): void {
  for (const listener of Array.from(liveRecordingTemplateListeners)) {
    listener();
  }
}

/** Subscribes to module-level live recording template updates (including rollbacks after unmount/remount). */
export function subscribeLiveRecordingTemplateState(listener: () => void): () => void {
  liveRecordingTemplateListeners.add(listener);
  return () => {
    liveRecordingTemplateListeners.delete(listener);
  };
}

function buildLiveRecordingTemplateScopeKey(
  orgSlug: unknown,
  userId: unknown,
  meetingId: unknown,
): string | null {
  const baseKey = buildMeetingPlaybooksStorageKey(orgSlug, userId);
  const safeMeetingId = sanitizePlaybookScopeSegment(meetingId);
  if (baseKey === null || safeMeetingId === '') return null;
  return `${baseKey}:${safeMeetingId}`;
}

/**
 * Reads in-memory live recording template state scoped to `(orgSlug, userId, meetingId)` so navigating
 * away from `/$slug/meetings/record` and returning mid-recording preserves the active minutes template.
 */
export function getLiveRecordingTemplateState(
  orgSlug: unknown,
  userId: unknown,
  meetingId: unknown,
): BuiltInSummaryTemplate | null {
  const key = buildLiveRecordingTemplateScopeKey(orgSlug, userId, meetingId);
  if (key === null || liveRecordingTemplateEntry === null || liveRecordingTemplateEntry.scopeKey !== key) {
    return null;
  }
  return liveRecordingTemplateEntry.template;
}

/**
 * Saves or clears in-memory live recording template state for `(orgSlug, userId, meetingId)`.
 * Returns a monotonic write token that callers can pass to `rollbackLiveRecordingTemplateState`
 * so an unmounted/late failed request only rolls back its own optimistic write.
 */
export function setLiveRecordingTemplateState(
  orgSlug: unknown,
  userId: unknown,
  meetingId: unknown,
  template: BuiltInSummaryTemplate | null,
  options?: { readonly pending?: boolean | undefined },
): number {
  const key = buildLiveRecordingTemplateScopeKey(orgSlug, userId, meetingId);
  const token = ++liveRecordingTemplateSeq;
  if (
    key === null ||
    template === null ||
    !(MEETING_SUMMARY_TEMPLATES as readonly string[]).includes(template)
  ) {
    if (key === null || liveRecordingTemplateEntry?.scopeKey === key) {
      liveRecordingTemplateEntry = null;
      notifyLiveRecordingTemplateListeners();
    }
    return token;
  }
  liveRecordingTemplateEntry = {
    scopeKey: key,
    template,
    token,
    pending: options?.pending === true,
  };
  notifyLiveRecordingTemplateListeners();
  return token;
}

/** Returns true while an optimistic `meetings.setTemplate` switch for this scope is still in flight. */
export function isLiveRecordingTemplatePending(
  orgSlug: unknown,
  userId: unknown,
  meetingId: unknown,
): boolean {
  const key = buildLiveRecordingTemplateScopeKey(orgSlug, userId, meetingId);
  if (key === null || liveRecordingTemplateEntry === null || liveRecordingTemplateEntry.scopeKey !== key) {
    return false;
  }
  return liveRecordingTemplateEntry.pending;
}

/** Marks an in-flight optimistic live template write as confirmed once `meetings.setTemplate` succeeds. */
export function confirmLiveRecordingTemplateState(
  orgSlug: unknown,
  userId: unknown,
  meetingId: unknown,
  expectedToken: number,
): boolean {
  const key = buildLiveRecordingTemplateScopeKey(orgSlug, userId, meetingId);
  if (
    key === null ||
    liveRecordingTemplateEntry === null ||
    liveRecordingTemplateEntry.scopeKey !== key ||
    liveRecordingTemplateEntry.token !== expectedToken
  ) {
    return false;
  }
  liveRecordingTemplateEntry = {
    ...liveRecordingTemplateEntry,
    pending: false,
  };
  notifyLiveRecordingTemplateListeners();
  return true;
}

/**
 * Rolls back an optimistic live template write only if the module-level entry for `(orgSlug, userId, meetingId)`
 * still holds `expectedToken` (preventing ABA overwrites or post-sign-out resurrection).
 * Optional `beforeNotify` runs atomically after restoring the template entry and before notifying subscribers
 * so companion stores (such as live playbook state) stay consistent in one notification.
 */
export function rollbackLiveRecordingTemplateState(
  orgSlug: unknown,
  userId: unknown,
  meetingId: unknown,
  expectedToken: number,
  previousTemplate: BuiltInSummaryTemplate | null,
  beforeNotify?: () => void,
): boolean {
  const key = buildLiveRecordingTemplateScopeKey(orgSlug, userId, meetingId);
  if (
    key === null ||
    liveRecordingTemplateEntry === null ||
    liveRecordingTemplateEntry.scopeKey !== key ||
    liveRecordingTemplateEntry.token !== expectedToken
  ) {
    return false;
  }
  const nextToken = ++liveRecordingTemplateSeq;
  if (
    previousTemplate === null ||
    !(MEETING_SUMMARY_TEMPLATES as readonly string[]).includes(previousTemplate)
  ) {
    liveRecordingTemplateEntry = null;
  } else {
    liveRecordingTemplateEntry = {
      scopeKey: key,
      template: previousTemplate,
      token: nextToken,
      pending: false,
    };
  }
  beforeNotify?.();
  notifyLiveRecordingTemplateListeners();
  return true;
}

/** Clears the in-memory live recording template state (called on meeting change, org switch, and sign-out). */
export function clearLiveRecordingTemplateState(): void {
  liveRecordingTemplateSeq += 1;
  liveRecordingTemplateEntry = null;
  notifyLiveRecordingTemplateListeners();
}

/** Encodes the active template/playbook pair into a `<NativeSelect>` option value. */
export function buildLiveSwitcherValue(
  summaryTemplate: BuiltInSummaryTemplate,
  selectedPlaybookId: string,
  allPlaybooks: readonly MeetingPlaybook[],
): string {
  if (selectedPlaybookId !== '') {
    const found = allPlaybooks.find((pb) => pb.id === selectedPlaybookId) ?? null;
    if (found !== null && found.baseTemplate === summaryTemplate) {
      return `playbook:${found.id}`;
    }
  }
  return `template:${summaryTemplate}`;
}

/** Parses a `<NativeSelect>` switcher value back into a validated built-in template or playbook selection. */
export function parseLiveSwitcherValue(
  raw: string,
  allPlaybooks: readonly MeetingPlaybook[],
): LiveSwitcherSelection | null {
  if (typeof raw !== 'string') return null;
  if (raw.startsWith('template:')) {
    const code = raw.slice('template:'.length);
    if ((MEETING_SUMMARY_TEMPLATES as readonly string[]).includes(code)) {
      return { kind: 'template', template: code as BuiltInSummaryTemplate, playbook: null };
    }
    return null;
  }
  if (raw.startsWith('playbook:')) {
    const id = raw.slice('playbook:'.length);
    const found = allPlaybooks.find((pb) => pb.id === id) ?? null;
    if (found) {
      return { kind: 'playbook', template: found.baseTemplate, playbook: found };
    }
    return null;
  }
  return null;
}

/** Resolves a concise human-readable display label for the active template or playbook. */
export function resolveActiveStructureLabel(params: {
  readonly summaryTemplate: BuiltInSummaryTemplate;
  readonly activePlaybook: MeetingPlaybook | null;
  readonly locale: PlaybookLocale;
}): string {
  const copy = getLiveParallelNotesCopy(params.locale);
  if (params.activePlaybook && params.activePlaybook.baseTemplate === params.summaryTemplate) {
    return `${params.activePlaybook.title} (${copy.templateNames[params.activePlaybook.baseTemplate]})`;
  }
  return copy.templateNames[params.summaryTemplate];
}
