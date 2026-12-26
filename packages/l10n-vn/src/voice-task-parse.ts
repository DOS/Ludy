// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Vietnamese (with or without diacritics) and English Voice-to-Task transcript parser (#11627).
// Zero AI calls, zero async I/O, pure synchronous TypeScript building on parseTodoQuickAdd.

import { assertValidTimeZone } from './time-zone.ts';
import {
  buildTitleWithoutSpans,
  parseTodoQuickAdd,
  type TodoQuickAddRecurrence,
} from './todo-quick-add.ts';

export const VOICE_TASK_TRANSCRIPT_MAX = 2000;
export const VOICE_TASK_TITLE_MAX = 300;
export const VOICE_TASK_CHECKLIST_MAX = 20;
export const VOICE_TASK_CHECKLIST_ITEM_MAX = 200;
export const DEFAULT_VOICE_TASK_TIMEZONE = 'Asia/Ho_Chi_Minh';

export type VoiceTaskTodoPriority = 1 | 2 | 3 | 4;
export type VoiceTaskProjectPriority = 'urgent' | 'high' | 'medium' | 'low' | 'none';

interface VoiceTaskTargetCandidate {
  id: string;
  name: string;
}

interface VoiceTaskHintMatch {
  id: string;
  name: string;
  matchedText: string;
}

interface VoiceTaskParseOptions {
  now?: Date | undefined;
  timezone?: string | undefined;
  timeZone?: string | undefined;
  locale?: 'vi' | 'en' | undefined;
  projects?: readonly VoiceTaskTargetCandidate[] | undefined;
  lists?: readonly VoiceTaskTargetCandidate[] | undefined;
}

interface VoiceTaskParseResult {
  transcript: string;
  title: string;
  /** Title keeping recurrence text intact for project tasks (which cannot be created recurring here). */
  projectTitle: string;
  description: string;
  dueOn: string | null;
  dueTime: string | null;
  dueAt: string | null;
  remindAt: string | null;
  timezone: string;
  recurrence: TodoQuickAddRecurrence | null;
  todoPriority: VoiceTaskTodoPriority;
  projectPriority: VoiceTaskProjectPriority;
  hasExplicitPriority: boolean;
  checklist: string[];
  tags: string[];
  projectHint: VoiceTaskHintMatch | null;
  listHint: VoiceTaskHintMatch | null;
  suggestedTarget: 'todo' | 'project_task';
}

const EM_OR_EN_DASH_RE = /[\u2013\u2014]/g;

function stripControlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if ((code >= 0 && code <= 8) || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127) {
      out += ' ';
    } else {
      out += raw[i]!;
    }
  }
  return out;
}

/** Maps a personal to-do priority (1..4) into a project task priority enum. */
export function todoPriorityToProjectPriority(
  priority: VoiceTaskTodoPriority | null | undefined,
): VoiceTaskProjectPriority {
  if (priority === 1) return 'urgent';
  if (priority === 2) return 'high';
  if (priority === 3) return 'medium';
  if (priority === 4) return 'low';
  return 'none';
}

/** Maps a project task priority enum into a personal to-do priority (1..4). */
export function projectPriorityToTodoPriority(
  priority: VoiceTaskProjectPriority | null | undefined,
): VoiceTaskTodoPriority {
  if (priority === 'urgent') return 1;
  if (priority === 'high') return 2;
  if (priority === 'medium') return 3;
  return 4;
}

function foldVn(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

function normalizeLookup(text: string): string {
  return foldVn(text)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function normalizeAccentSensitive(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function hasNonAsciiDiacritics(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 127) return true;
  }
  return false;
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanTextFragment(raw: string, maxLen: number): string {
  return stripControlChars(raw)
    .replace(EM_OR_EN_DASH_RE, '-')
    .replace(/\s+/g, ' ')
    .replace(/^(?:[\s,.;:]+|[-*•\u2013\u2014]+(?=\s|$))+/, '')
    .replace(/[\s,.;:-]+$/, '')
    .trim()
    .slice(0, maxLen)
    .trim();
}

function normalizeTranscript(raw: string): string {
  return stripControlChars(raw.normalize('NFC').replace(/\r\n?/g, '\n'))
    .replace(EM_OR_EN_DASH_RE, '-')
    .trim()
    .slice(0, VOICE_TASK_TRANSCRIPT_MAX)
    .trim();
}

interface DedupeChecklistResult {
  items: string[];
  truncated: boolean;
}

function dedupeChecklist(items: readonly string[], stripLeadingMarker = true): DedupeChecklistResult {
  const out: string[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const item of items) {
    const withoutMarker = stripLeadingMarker
      ? item.replace(/^(?:(?:bước|buoc|step)\s*\d+\s*[:.)-]?(?=\s|$)|\d+\s*[.)](?=\s|$)|[-*•](?=\s|$))\s*/iu, '')
      : item;
    const rawTrimmed = stripControlChars(withoutMarker)
      .replace(EM_OR_EN_DASH_RE, '-')
      .replace(/\s+/g, ' ')
      .replace(/^(?:[\s,.;:]+|[-*•\u2013\u2014]+(?=\s|$))+/, '')
      .replace(/[\s,.;:-]+$/, '')
      .trim();
    if (!rawTrimmed) continue;
    if (rawTrimmed.length > VOICE_TASK_CHECKLIST_ITEM_MAX) {
      truncated = true;
    }
    const cleaned = rawTrimmed.slice(0, VOICE_TASK_CHECKLIST_ITEM_MAX).trim();
    if (!cleaned) continue;
    const key = cleaned.normalize('NFC').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (out.length >= VOICE_TASK_CHECKLIST_MAX) {
      truncated = true;
      break;
    }
    out.push(cleaned);
  }
  return { items: out, truncated };
}

const NON_STEP_NUMBER_PRECEDING = new Set([
  'tang',
  'lau',
  'phong',
  'quy',
  'phan',
  'trang',
  'ngay',
  'thang',
  'nam',
  'so',
  'lan',
  'cau',
  'truoc',
  'sau',
  'tu',
  'den',
  'ban',
  'hang',
  'floor',
  'quarter',
  'page',
  'day',
  'month',
  'year',
  'before',
  'after',
  'room',
]);

function previousWordFolded(text: string, index: number): string {
  const prefix = text.slice(0, index).trimEnd();
  const m = /([\p{L}\p{N}]+)$/u.exec(prefix);
  return m ? foldVn(m[1]!) : '';
}

function collectSequentialNumberedMatches(
  text: string,
  explicitCue: boolean,
): RegExpExecArray[] {
  const markerRe =
    /(?:^|[\s,;.\n])(?:(?:bước|buoc|step)\s*(\d+)\s*[:.)-]?|(\d+)\s*[.)])(?=\s+\S)/giu;
  const seq: RegExpExecArray[] = [];
  let expected = 1;
  for (const m of text.matchAll(markerRe)) {
    const numStr = m[1] ?? m[2];
    const num = Number(numStr);
    if (num !== expected) continue;
    // Without an explicit checklist cue, guard bare "1." after nouns like "tầng 1." or "quý 1."
    if (!explicitCue && m[1] === undefined) {
      const prev = previousWordFolded(text, m.index ?? 0);
      if (prev && NON_STEP_NUMBER_PRECEDING.has(prev)) continue;
    }
    seq.push(m as RegExpExecArray);
    expected += 1;
  }
  return seq;
}

function splitChecklistBody(
  body: string,
  explicitCue: boolean,
  requireMultiple = false,
): DedupeChecklistResult {
  const trimmed = body.trim();
  if (!trimmed) return { items: [], truncated: false };

  // 1. Sequential numbered items ("1. ... 2. ... 3. ...") or spoken "bước 1 ... bước 2 ..."
  const numberedMatches = collectSequentialNumberedMatches(trimmed, explicitCue);
  if (numberedMatches.length >= 2) {
    const parts: string[] = [];
    if (explicitCue) {
      const leading = trimmed.slice(0, numberedMatches[0]!.index ?? 0).trim();
      if (leading) parts.push(leading);
    }
    for (let i = 0; i < numberedMatches.length; i += 1) {
      const m = numberedMatches[i]!;
      const start = (m.index ?? 0) + m[0].length;
      const end = i + 1 < numberedMatches.length ? (numberedMatches[i + 1]!.index ?? trimmed.length) : trimmed.length;
      const seg = trimmed.slice(start, end).trim();
      if (seg) parts.push(seg);
    }
    return dedupeChecklist(parts, false);
  }

  // 2. Multiline bullet/dash lines
  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length >= 2) {
    const bulletLines = lines.filter((line) => /^(?:[-*•]\s+|\d+[.)]\s+|(?:bước|buoc|step)\s*\d+)/iu.test(line));
    if (explicitCue || bulletLines.length >= 2) {
      return dedupeChecklist(lines, true);
    }
  }

  // 3. Explicit cue followed by semicolon / comma (never inside decimals/thousands) / "và" / "and" separated items
  if (explicitCue) {
    if (trimmed.includes(';')) {
      const res = dedupeChecklist(trimmed.split(';'), true);
      return !requireMultiple || res.items.length >= 2 ? res : { items: [], truncated: false };
    }
    const commaParts = trimmed
      .split(/\s*(?:(?<!\d),|,(?!\d))\s*|\s+(?:và|va|and)\s+/iu)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (commaParts.length >= 2) {
      return dedupeChecklist(commaParts, true);
    }
    if (!requireMultiple && lines.length === 1 && lines[0]) {
      return dedupeChecklist([lines[0]], true);
    }
  }

  return { items: [], truncated: false };
}

function extractChecklist(transcript: string): {
  header: string;
  checklist: string[];
  checklistTruncated: boolean;
} {
  // Explicit VI/EN checklist introducers. Bare nouns ("steps", "checklist", "các bước", "đầu việc")
  // accept ":" freely, require >= 2 separated items after "," or "-", or accept no separator right
  // before an explicit "1." / "bước 1" / "step 1" sequence so ordinary prose like
  // "Review next steps, send recap" or "gồm các bước sau khi họp" is never misparsed.
  const cuePatterns: ReadonlyArray<{ re: RegExp; requireMultipleUnlessColon: boolean }> = [
    {
      re: /(?:^|[\s,.;(\n])((?:bao\s+gồm|bao\s+gom|gồm|gom)\s+(?:các\s+bước|cac\s+buoc|các\s+đầu\s+việc|cac\s+dau\s+viec|các\s+việc|cac\s+viec))(?:(?:\s+(?:sau\s+đây|sau\s+day|sau|dưới\s+đây|duoi\s+day))\s*(?:([:,-])\s*|(?=(?:1\s*[.)]|(?:bước|buoc|step)\s*1\b)))|(?!\s+(?:sau\s+đây|sau\s+day|sau|dưới\s+đây|duoi\s+day)\b)\s*([:,-])?\s*)/iu,
      requireMultipleUnlessColon: false,
    },
    {
      re: /(?:^|[\s,.;(\n])((?:các\s+bước|cac\s+buoc|danh\s+sách\s+kiểm\s+tra|danh\s+sach\s+kiem\s+tra|đầu\s+việc|dau\s+viec)(?:\s+(?:sau\s+đây|sau\s+day|sau|dưới\s+đây|duoi\s+day))?)\s*(?:([:,-])\s*|(?=(?:1\s*[.)]|(?:bước|buoc|step)\s*1\b)))/iu,
      requireMultipleUnlessColon: true,
    },
    {
      re: /(?:^|[\s,.;(\n])((?:with\s+|including\s+)?(?:checklist|subtasks|sub-tasks|action\s+steps|steps)(?:\s+(?:below|as\s+follows))?)\s*(?:([:,-])\s*|(?=(?:1\s*[.)]|(?:bước|buoc|step)\s*1\b)))/iu,
      requireMultipleUnlessColon: true,
    },
    {
      re: /(?:^|[\s,.;(\n])((?:gồm|gom)\s*([:,-])?)\s*(?=(?:1\s*[.)]|(?:bước|buoc)\s*1\b))/iu,
      requireMultipleUnlessColon: false,
    },
  ];

  for (const { re, requireMultipleUnlessColon } of cuePatterns) {
    const match = re.exec(transcript);
    if (!match) continue;
    const sep = match[2] ?? match[3] ?? '';
    const requireMultiple = requireMultipleUnlessColon && sep !== ':';
    const cueStart = match.index;
    const bodyStart = cueStart + match[0].length;
    const body = transcript.slice(bodyStart);
    const { items, truncated } = splitChecklistBody(body, true, requireMultiple);
    if (items.length > 0) {
      const header = transcript.slice(0, cueStart).trim();
      return { header, checklist: items, checklistTruncated: truncated };
    }
  }

  // Implicit inline sequential numbered list ("... 1. Foo 2. Bar")
  const inlineSeq = collectSequentialNumberedMatches(transcript, false);
  if (inlineSeq.length >= 2) {
    const start = inlineSeq[0]!.index ?? 0;
    const body = transcript.slice(start);
    const { items, truncated } = splitChecklistBody(body, false);
    if (items.length >= 2) {
      const header = transcript.slice(0, start).trim();
      return { header, checklist: items, checklistTruncated: truncated };
    }
  }

  // Implicit multiline bullet list ("\n- Foo\n- Bar")
  const lines = transcript.split('\n');
  const firstBulletIdx = lines.findIndex((line, idx) => idx > 0 && /^(?:[-*•]|\d+[.)])\s+\S/u.test(line.trim()));
  if (firstBulletIdx > 0) {
    const body = lines.slice(firstBulletIdx).join('\n');
    const { items, truncated } = splitChecklistBody(body, false);
    if (items.length >= 2) {
      const header = lines.slice(0, firstBulletIdx).join(' ').trim();
      return { header, checklist: items, checklistTruncated: truncated };
    }
  }

  return { header: transcript, checklist: [], checklistTruncated: false };
}

interface CandidateMatchResult {
  match: VoiceTaskHintMatch | null;
  cleanedText: string;
}

function buildFoldedIndexMap(text: string): { folded: string; toOrigStart: number[]; toOrigEnd: number[] } {
  let folded = '';
  const toOrigStart: number[] = [];
  const toOrigEnd: number[] = [];
  let idx = 0;
  while (idx < text.length) {
    const cp = text.codePointAt(idx)!;
    const ch = String.fromCodePoint(cp);
    const step = ch.length;
    const foldedChar = foldVn(ch);
    for (let k = 0; k < foldedChar.length; k += 1) {
      folded += foldedChar[k]!;
      toOrigStart.push(idx);
      toOrigEnd.push(idx + step);
    }
    idx += step;
  }
  return { folded, toOrigStart, toOrigEnd };
}

function disambiguateFoldedGroup<T extends { name: string }>(
  group: readonly T[],
  matchedNameText: string,
): T | null {
  if (group.length === 0) return null;
  if (group.length === 1) return group[0]!;
  const targetExact = normalizeAccentSensitive(matchedNameText);
  const exactMatches = group.filter((c) => normalizeAccentSensitive(c.name) === targetExact);
  return exactMatches.length === 1 ? exactMatches[0]! : null;
}

function matchCandidateHint(
  text: string,
  candidates: readonly VoiceTaskTargetCandidate[] | undefined,
  cuePrefixes: readonly string[],
): CandidateMatchResult {
  if (!candidates || candidates.length === 0 || !text.trim()) {
    return { match: null, cleanedText: text };
  }

  const groupsByNorm = new Map<string, Array<{ id: string; name: string; norm: string }>>();
  for (const c of candidates) {
    const norm = normalizeLookup(c.name);
    if (norm.length < 2) continue;
    const bucket = groupsByNorm.get(norm);
    const entry = { id: c.id, name: c.name, norm };
    if (bucket) bucket.push(entry);
    else groupsByNorm.set(norm, [entry]);
  }

  const orderedGroups = [...groupsByNorm.entries()].sort((a, b) => b[0].length - a[0].length);
  if (orderedGroups.length === 0) {
    return { match: null, cleanedText: text };
  }

  const { folded, toOrigStart, toOrigEnd } = buildFoldedIndexMap(text);
  const prefixAlternation = cuePrefixes.map(escapeRegExp).join('|');

  // Pass 1: explicit spoken routing cue + candidate name (disambiguates accent-colliding names like "Bán hàng" vs "Bạn hàng")
  for (const [norm, group] of orderedGroups) {
    const wordsPattern = norm.split(' ').map(escapeRegExp).join('[^\\p{L}\\p{N}]+');
    const explicitRe = new RegExp(
      `(?:^|(?<=[\\s,.;:(]))(?:(?:cho|thuoc|trong|vao|o|for|in|to|under)\\s+)?(?:${prefixAlternation})\\s+(?:["'“”]?)(${wordsPattern})(?:["'“”]?)(?=$|[\\s,.;:!?)]|$)`,
      'iu',
    );
    const m = explicitRe.exec(folded);
    if (!m) continue;
    const startIdx = toOrigStart[m.index] ?? 0;
    const endFoldedPos = m.index + m[0].length - 1;
    const endIdx = toOrigEnd[endFoldedPos] ?? text.length;
    const matchedFull = text.slice(startIdx, endIdx).trim();
    const nameFoldedStart = m.index + m[0].lastIndexOf(m[1]!);
    const nameFoldedEnd = nameFoldedStart + m[1]!.length - 1;
    const matchedName = text
      .slice(toOrigStart[nameFoldedStart] ?? startIdx, toOrigEnd[nameFoldedEnd] ?? endIdx)
      .trim();
    const picked = disambiguateFoldedGroup(group, matchedName);
    if (!picked) continue;
    const cleaned = `${text.slice(0, startIdx)} ${text.slice(endIdx)}`.replace(/\s+/g, ' ').trim();
    return {
      match: { id: picked.id, name: picked.name, matchedText: matchedFull },
      cleanedText: cleaned,
    };
  }

  // Pass 2: best-effort exact candidate name match in text (keeps title intact when no explicit cue).
  // When the transcript contains any Vietnamese diacritics, require accent-sensitive equality so
  // ordinary words ("cho" vs "Chợ", "mua" vs "Mùa", "khó" vs "Kho", "bạn" vs "Bán") never hijack routing.
  const textHasAccents = hasNonAsciiDiacritics(text);
  for (const [norm, group] of orderedGroups) {
    if (norm.length < 3) continue;
    const wordsPattern = norm.split(' ').map(escapeRegExp).join('[^\\p{L}\\p{N}]+');
    const bareRe = new RegExp(`(?:^|(?<=[\\s,.;:("']))(${wordsPattern})(?=$|[\\s,.;:!?)"'])`, 'iu');
    const m = bareRe.exec(folded);
    if (!m) continue;
    const startIdx = toOrigStart[m.index] ?? 0;
    const endFoldedPos = m.index + m[0].length - 1;
    const endIdx = toOrigEnd[endFoldedPos] ?? text.length;
    const matchedText = text.slice(startIdx, endIdx).trim();
    const picked = disambiguateFoldedGroup(group, matchedText);
    if (!picked) continue;
    if (
      (textHasAccents || hasNonAsciiDiacritics(matchedText)) &&
      normalizeAccentSensitive(matchedText) !== normalizeAccentSensitive(picked.name)
    ) {
      continue;
    }
    return {
      match: { id: picked.id, name: picked.name, matchedText },
      cleanedText: text,
    };
  }

  return { match: null, cleanedText: text };
}

interface PriorityExtraction {
  todoPriority: VoiceTaskTodoPriority;
  projectPriority: VoiceTaskProjectPriority;
  hasExplicitPriority: boolean;
  cleanedText: string;
  atEnd: boolean;
  atClauseEdge: boolean;
}

interface PriorityRule {
  re: RegExp;
  todoPriority: VoiceTaskTodoPriority;
  projectPriority: VoiceTaskProjectPriority;
  /** Bare adjectives ("important", "critical", "quan trọng") stay in the title unless separated by punctuation. */
  stripOnlyWhenPunctuated?: boolean;
}

const VOICE_PRIORITY_RULES_COMMON: readonly PriorityRule[] = [
  {
    re: /(?:^|(?<=[\s,.;:(]))(?:rất\s+gấp|rat\s+gap|cực\s+gấp|cuc\s+gap|gấp\s+lắm|gap\s+lam|khẩn\s+cấp|khan\s+cap|ưu\s+tiên\s+khẩn(?:\s+cấp)?|uu\s+tien\s+khan(?:\s+cap)?|urgent(?:\s+priority)?|priority\s*[:=]?\s*urgent|asap|critical\s+priority)(?=$|[\s,.;:!?)])/iu,
    todoPriority: 1,
    projectPriority: 'urgent',
  },
  {
    re: /(?:^|(?<=[\s,.;:(]))gấp(?=$|[\s,.;:!?)])(?!\s+(?:đôi|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười|trăm|rưỡi|bội|lần|mấy|nhiều|\d+(?:[.,]\d+)?|quần|áo|giấy|chăn|mền|gọn|lại|khúc|nếp)(?![\p{L}\p{N}]))/iu,
    todoPriority: 1,
    projectPriority: 'urgent',
  },
  {
    re: /(?:^|(?<=[\s,.;:(]))critical(?=$|[\s,.;:!?)])/iu,
    todoPriority: 1,
    projectPriority: 'urgent',
    stripOnlyWhenPunctuated: true,
  },
  {
    re: /(?:^|(?<=[\s,.;:(]))(?:ưu\s+tiên\s+cao|uu\s+tien\s+cao|high\s+priority|priority\s*[:=]?\s*high)(?=$|[\s,.;:!?)])/iu,
    todoPriority: 2,
    projectPriority: 'high',
  },
  {
    re: /(?:^|(?<=[\s,.;:(]))(?:quan\s+trọng|quan\s+trong|important)(?=$|[\s,.;:!?)])/iu,
    todoPriority: 2,
    projectPriority: 'high',
    stripOnlyWhenPunctuated: true,
  },
  {
    re: /(?:^|(?<=[\s,.;:(]))(?:ưu\s+tiên\s+trung\s+bình|uu\s+tien\s+trung\s+binh|medium\s+priority|priority\s*[:=]?\s*medium|normal\s+priority)(?=$|[\s,.;:!?)])/iu,
    todoPriority: 3,
    projectPriority: 'medium',
  },
  {
    re: /(?:^|(?<=[\s,.;:(]))(?:ưu\s+tiên\s+thấp|uu\s+tien\s+thap|không\s+gấp|low\s+priority|priority\s*[:=]?\s*low)(?=$|[\s,.;:!?)])/iu,
    todoPriority: 4,
    projectPriority: 'low',
  },
];

// Diacritic-free Vietnamese "gap" (= gấp) is gated away from English locale and away from verb "gặp" ("can gap khach hang"):
// match bare ASCII "gap" strictly at a clause end.
const VN_ASCII_GAP_RULE: PriorityRule = {
  re: /(?:(?<=[\s,.;:(])(?:(?:can|viec)\s+)?gap(?=\s*(?:$|[.,;!?)\]])))/iu,
  todoPriority: 1,
  projectPriority: 'urgent',
};

function extractSpokenPriority(text: string, locale?: 'vi' | 'en'): PriorityExtraction | null {
  const nfc = text.normalize('NFC');
  // Avoid matching negated urgent/high phrases ("không gấp", "chưa gấp", "không khẩn cấp", "không quan trọng", "not urgent", "not important").
  // ASCII "gap" is only negated at a clause end so "chua gap khach hang" / "khong gap khach hang" (= gặp) stays intact.
  const negatedPriorityRe =
    locale === 'en'
      ? /(?:^|(?<=[\s,.;:(]))(?:không|khong|chưa|chua|not)\s+(?:rất\s+|rat\s+)?(?:gấp|khẩn\s+cấp|khan\s+cap|urgent(?:\s+priority)?|quan\s+trọng|quan\s+trong|important|ưu\s+tiên\s+cao|uu\s+tien\s+cao|high\s+priority)(?=$|[\s,.;:!?)])/iu
      : /(?:^|(?<=[\s,.;:(]))(?:không|khong|chưa|chua|not)\s+(?:rất\s+|rat\s+)?(?:(?:gấp|khẩn\s+cấp|khan\s+cap|urgent(?:\s+priority)?|quan\s+trọng|quan\s+trong|important|ưu\s+tiên\s+cao|uu\s+tien\s+cao|high\s+priority)(?=$|[\s,.;:!?)])|gap(?=\s*(?:$|[.,;!?)\]])))/iu;
  const notUrgentMatch = negatedPriorityRe.exec(nfc);
  if (notUrgentMatch) {
    const start = notUrgentMatch.index;
    const end = start + notUrgentMatch[0].length;
    const before = nfc.slice(0, start);
    const after = nfc.slice(end);
    const cleaned = (
      before.endsWith('(') && after.startsWith(')')
        ? `${before.slice(0, -1)} ${after.slice(1)}`
        : `${before} ${after}`
    )
      .replace(/\s+/g, ' ')
      .trim();
    const atStart = /^[\s,.;:(-]*$/.test(before);
    const atEnd = /^[\s.,;!?)\]]*$/.test(after);
    const punctuated = /[,.;:(]\s*$/.test(before) || /^\s*[,.;:!?)[\]]/.test(after);
    return {
      todoPriority: 4,
      projectPriority: 'low',
      hasExplicitPriority: true,
      cleanedText: cleaned,
      atEnd,
      atClauseEdge: atStart || atEnd || punctuated,
    };
  }

  const rules = locale === 'en' ? VOICE_PRIORITY_RULES_COMMON : [
    VOICE_PRIORITY_RULES_COMMON[0]!,
    VOICE_PRIORITY_RULES_COMMON[1]!,
    VN_ASCII_GAP_RULE,
    ...VOICE_PRIORITY_RULES_COMMON.slice(2),
  ];

  for (const rule of rules) {
    const m = rule.re.exec(nfc);
    if (!m) continue;
    const start = m.index;
    const end = start + m[0].length;
    // Strip optional enclosing parentheses like "(gấp)" cleanly.
    const before = nfc.slice(0, start);
    const after = nfc.slice(end);
    let cleaned: string;
    if (before.endsWith('(') && after.startsWith(')')) {
      cleaned = `${before.slice(0, -1)} ${after.slice(1)}`;
    } else {
      cleaned = `${before} ${after}`;
    }
    const atStart = /^[\s,.;:(-]*$/.test(before);
    const atEnd = /^[\s.,;!?)\]]*$/.test(after);
    const beforePunctuated = /[,.;:(-]\s*$/.test(before);
    const afterPunctuated = /^\s*[,.;:!?)\]-]/.test(after);
    const parenthesized = before.endsWith('(') && after.startsWith(')');
    const punctuated = beforePunctuated || afterPunctuated;
    const separatedByPunctuation =
      parenthesized ||
      (atStart && !atEnd && afterPunctuated) ||
      (!atStart && atEnd && beforePunctuated) ||
      (!atStart && !atEnd && beforePunctuated && afterPunctuated);
    return {
      todoPriority: rule.todoPriority,
      projectPriority: rule.projectPriority,
      hasExplicitPriority: true,
      cleanedText: cleaned.replace(/\s+/g, ' ').trim(),
      atEnd,
      atClauseEdge: rule.stripOnlyWhenPunctuated ? separatedByPunctuation : (atStart || atEnd || punctuated),
    };
  }
  return null;
}

/**
 * Deterministically parses a Vietnamese or English spoken task transcript into structured
 * title, due date/time, priority, checklist items, and caller-scoped project/list hints.
 */
export function parseVoiceTaskTranscript(
  rawTranscript: string,
  options: VoiceTaskParseOptions = {},
): VoiceTaskParseResult {
  const now = options.now ?? new Date();
  const timezone = options.timezone ?? options.timeZone ?? DEFAULT_VOICE_TASK_TIMEZONE;
  assertValidTimeZone(timezone);

  const transcript = normalizeTranscript(rawTranscript);
  if (!transcript) {
    return {
      transcript: '',
      title: '',
      projectTitle: '',
      description: '',
      dueOn: null,
      dueTime: null,
      dueAt: null,
      remindAt: null,
      timezone,
      recurrence: null,
      todoPriority: 4,
      projectPriority: 'none',
      hasExplicitPriority: false,
      checklist: [],
      tags: [],
      projectHint: null,
      listHint: null,
      suggestedTarget: 'todo',
    };
  }

  const { header, checklist, checklistTruncated } = extractChecklist(transcript);
  let working = header || checklist[0] || transcript;

  // Match caller-provided project and list hints (explicit cues strip routing phrase cleanly)
  const projectMatch = matchCandidateHint(working, options.projects, ['du an', 'project']);
  working = projectMatch.cleanedText;

  const listMatch = matchCandidateHint(working, options.lists, ['danh sach', 'list']);
  working = listMatch.cleanedText;

  // Run parseTodoQuickAdd for dates, times, !p1..p4 priority, #tags, and /List tokens
  const quick = parseTodoQuickAdd(working, { now, timeZone: timezone });

  // Guard Vietnamese "Thu <2-7> triệu/tỷ/ngàn/đồng/k/..." (collect money/units) from being misread as Thursday ("Thứ 5")
  const vnCollectMoneyAfterWeekdayRe =
    /^\s*(?:triệu|trieu|tỷ|ty|ngàn|ngan|nghìn|nghin|trăm|tram|đồng|dong|vnd|usd|đ|k|tr|%|tờ|cái|hộp|thùng|chiếc|kg|lít)(?![\p{L}\p{N}])/iu;
  const falsePositiveThuDates = new Set(
    quick.tokens.filter((t) => {
      if (t.kind !== 'date') return false;
      const rawSpan = working.slice(t.start, t.end).trim();
      return /^thu\s+[2-7]$/i.test(rawSpan) && vnCollectMoneyAfterWeekdayRe.test(working.slice(t.end));
    }),
  );
  const effectiveQuickTokens =
    falsePositiveThuDates.size > 0
      ? quick.tokens.filter((t) => !falsePositiveThuDates.has(t))
      : quick.tokens;
  const clearFalseDate =
    falsePositiveThuDates.size > 0 &&
    !effectiveQuickTokens.some((t) => t.kind === 'date' || t.kind === 'recurrence');

  // Match /ListName token from parseTodoQuickAdd against caller's lists with accent disambiguation
  let finalListHint = listMatch.match;
  let matchedSlashList = false;
  if (!finalListHint && quick.listName && options.lists && options.lists.length > 0) {
    const targetNorm = normalizeLookup(quick.listName);
    const sameFolded = options.lists.filter((l) => normalizeLookup(l.name) === targetNorm);
    const matched = disambiguateFoldedGroup(sameFolded, quick.listName);
    if (matched) {
      finalListHint = { id: matched.id, name: matched.name, matchedText: `/${quick.listName}` };
      matchedSlashList = true;
    }
  }

  // Keep unmatched /List tokens intact in title (matching quick-add.ts), and always keep /List, #tags, and recurrence in projectTitle
  const todoStrippedTokens = effectiveQuickTokens.filter((t) => t.kind !== 'list' || matchedSlashList);
  let titleCandidate = buildTitleWithoutSpans(working, todoStrippedTokens);
  const projectStrippedTokens = effectiveQuickTokens.filter(
    (t) => t.kind !== 'recurrence' && t.kind !== 'tag' && t.kind !== 'list',
  );
  let projectTitleCandidate = buildTitleWithoutSpans(working, projectStrippedTokens);
  let todoPriority: VoiceTaskTodoPriority = quick.priority ?? 4;
  let projectPriority: VoiceTaskProjectPriority =
    quick.priority !== null ? todoPriorityToProjectPriority(quick.priority) : 'none';
  let hasExplicitPriority = quick.priority !== null;

  if (!hasExplicitPriority) {
    const spokenPriority = extractSpokenPriority(titleCandidate, options.locale);
    if (spokenPriority) {
      todoPriority = spokenPriority.todoPriority;
      projectPriority = spokenPriority.projectPriority;
      hasExplicitPriority = true;
      if (
        spokenPriority.atClauseEdge &&
        cleanTextFragment(spokenPriority.cleanedText, VOICE_TASK_TITLE_MAX).length > 0
      ) {
        titleCandidate = spokenPriority.cleanedText;
      }
      const spokenForProject = extractSpokenPriority(projectTitleCandidate, options.locale);
      if (
        spokenForProject &&
        spokenForProject.atClauseEdge &&
        cleanTextFragment(spokenForProject.cleanedText, VOICE_TASK_TITLE_MAX).length > 0
      ) {
        projectTitleCandidate = spokenForProject.cleanedText;
      }
    }
  }

  let dueOn = clearFalseDate ? null : quick.dueOn;
  let dueTime = quick.dueTime;
  let dueAt = clearFalseDate ? null : quick.dueAt;
  let remindAt = clearFalseDate ? null : quick.remindAt;
  let recurrence = quick.recurrence;
  const finalChecklist = [...checklist];

  // If the header had no due date or priority, accept ONLY a contiguous trailing date/time/priority suffix at the end of the last step.
  if (finalChecklist.length > 0 && (dueOn === null || !hasExplicitPriority)) {
    const lastIdx = finalChecklist.length - 1;
    let lastStep = finalChecklist[lastIdx]!;

    // 1. Trailing spoken priority at the very end of the step (e.g. "... ngày mai 9h gấp")
    if (!hasExplicitPriority) {
      const tailPriority = extractSpokenPriority(lastStep, options.locale);
      if (tailPriority && tailPriority.atEnd && tailPriority.atClauseEdge) {
        const strippedStep = cleanTextFragment(tailPriority.cleanedText, VOICE_TASK_CHECKLIST_ITEM_MAX);
        if (strippedStep.length > 0) {
          todoPriority = tailPriority.todoPriority;
          projectPriority = tailPriority.projectPriority;
          hasExplicitPriority = true;
          lastStep = strippedStep;
        }
      }
    }

    // 2. Contiguous trailing date/time suffix only (never strip mid-step dates, #tags, /List, or repeating steps)
    if (dueOn === null) {
      const tailQuick = parseTodoQuickAdd(lastStep, { now, timeZone: timezone });
      const dtTokens = tailQuick.tokens
        .filter((t) => t.kind === 'date' || t.kind === 'time')
        .sort((a, b) => a.start - b.start);
      if (tailQuick.recurrence === null && tailQuick.dueOn !== null && dtTokens.length > 0) {
        let contiguousSuffix = true;
        for (let i = 0; i < dtTokens.length - 1; i += 1) {
          const gap = lastStep.slice(dtTokens[i]!.end, dtTokens[i + 1]!.start);
          if (!/^[\s,.;:()-]*$/.test(gap)) {
            contiguousSuffix = false;
            break;
          }
        }
        const trailingAfter = lastStep.slice(dtTokens[dtTokens.length - 1]!.end);
        if (!/^[\s,.;:!?)[\]]*$/.test(trailingAfter)) {
          contiguousSuffix = false;
        }
        if (contiguousSuffix) {
          const strippedStep = cleanTextFragment(
            buildTitleWithoutSpans(lastStep, dtTokens),
            VOICE_TASK_CHECKLIST_ITEM_MAX,
          );
          if (strippedStep.length > 0) {
            dueOn = tailQuick.dueOn;
            dueTime = tailQuick.dueTime;
            dueAt = tailQuick.dueAt;
            remindAt = tailQuick.remindAt;
            lastStep = strippedStep;
          }
        }
      }
    }

    // 3. Re-check trailing priority after stripping date/time (handles "... Chốt giá gấp ngày mai")
    if (!hasExplicitPriority) {
      const tailPriorityAfterDate = extractSpokenPriority(lastStep, options.locale);
      if (tailPriorityAfterDate && tailPriorityAfterDate.atEnd) {
        const strippedStep = cleanTextFragment(
          tailPriorityAfterDate.cleanedText,
          VOICE_TASK_CHECKLIST_ITEM_MAX,
        );
        if (strippedStep.length > 0) {
          todoPriority = tailPriorityAfterDate.todoPriority;
          projectPriority = tailPriorityAfterDate.projectPriority;
          hasExplicitPriority = true;
          lastStep = strippedStep;
        }
      }
    }

    finalChecklist[lastIdx] = lastStep;
  }

  const rawTitleNormalized = cleanTextFragment(titleCandidate, VOICE_TASK_TRANSCRIPT_MAX);
  const rawProjectTitleNormalized = cleanTextFragment(projectTitleCandidate, VOICE_TASK_TRANSCRIPT_MAX);
  const titleTruncated =
    rawTitleNormalized.length > VOICE_TASK_TITLE_MAX ||
    rawProjectTitleNormalized.length > VOICE_TASK_TITLE_MAX;

  let title = cleanTextFragment(titleCandidate, VOICE_TASK_TITLE_MAX);
  if (!title) {
    title = cleanTextFragment(header || finalChecklist[0] || transcript, VOICE_TASK_TITLE_MAX);
  }
  let projectTitle = cleanTextFragment(projectTitleCandidate, VOICE_TASK_TITLE_MAX);
  if (!projectTitle) {
    projectTitle = title;
  }

  // Preserve full transcript in description whenever long dictation truncated the title or checklist.
  const description = titleTruncated || checklistTruncated ? transcript : '';

  const suggestedTarget: 'todo' | 'project_task' = projectMatch.match !== null ? 'project_task' : 'todo';

  return {
    transcript,
    title,
    projectTitle,
    description,
    dueOn,
    dueTime,
    dueAt,
    remindAt,
    timezone,
    recurrence,
    todoPriority,
    projectPriority,
    hasExplicitPriority,
    checklist: finalChecklist,
    tags: quick.tags,
    projectHint: projectMatch.match,
    listHint: finalListHint,
    suggestedTarget,
  };
}
