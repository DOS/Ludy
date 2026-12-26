// SPDX-License-Identifier: AGPL-3.0-only
// Pure TypeScript, zero-dependency offline VI/EN voice transcript parser, Web Speech adapter,
// clipboard paste helper, validation, and LudyClient RPC wrappers for Mobile Voice Quick Capture
// (Wave 37B Slice 1, issue #11748). Hermes-safe (no Unicode property escapes or regex lookbehinds).

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { CachedTodoPriority } from './cache.ts';
import {
  DEFAULT_TEAMWORK_TIME_ZONE,
  addLocalDays,
  canUseTeamwork,
  classifyTeamworkError,
  nextMondayFrom,
  type TeamworkActionOutcome,
} from './model.ts';
import { MAX_OFFLINE_CAPTURE_BODY_LEN, MAX_OFFLINE_NOTE_TITLE_LEN } from './offline-queue.ts';
import { validateDueDateYmd } from './task-detail-model.ts';

export const VOICE_TRANSCRIPT_MAX = 2000;
export const VOICE_TITLE_MAX = 300;
export const VOICE_NOTE_TITLE_MAX = MAX_OFFLINE_NOTE_TITLE_LEN;
export const VOICE_DESCRIPTION_MAX = 2000;
export const VOICE_CHECKLIST_MAX = 20;
export const VOICE_CHECKLIST_ITEM_MAX = 200;

export type VoiceCaptureTarget = 'todo' | 'project_task' | 'note';
export type VoiceCaptureProjectPriority = 'urgent' | 'high' | 'medium' | 'low' | 'none';
export type VoiceCaptureSpeechLocale = 'vi-VN' | 'en-US';
export type VoiceCaptureSpeechState =
  | 'idle'
  | 'starting'
  | 'listening'
  | 'unsupported'
  | 'permission_denied'
  | 'no_speech'
  | 'network'
  | 'error';

export interface VoiceCaptureCandidate {
  id: string;
  name: string;
}

export type VoiceCaptureContextApiResult = Awaited<
  ReturnType<LudyClient['projects']['voiceCapture']['context']>
>;
export type VoiceCaptureStructureApiResult = Awaited<
  ReturnType<LudyClient['projects']['voiceCapture']['structure']>
>;
export type VoiceCaptureAiState = VoiceCaptureStructureApiResult['aiState'];

export interface VoiceCaptureClient {
  projects: Pick<LudyClient['projects'], 'createTask'> & {
    voiceCapture: Pick<LudyClient['projects']['voiceCapture'], 'context' | 'structure'>;
  };
  tasks: Pick<LudyClient['tasks'], 'create'>;
  notes: {
    todos: Pick<LudyClient['notes']['todos'], 'create'>;
  };
}

export interface VoiceCaptureParsedDraft {
  transcript: string;
  title: string;
  description: string;
  dueOn: string | null;
  dueTime: string | null;
  todoPriority: CachedTodoPriority;
  projectPriority: VoiceCaptureProjectPriority;
  hasExplicitPriority: boolean;
  checklist: string[];
  suggestedTarget: VoiceCaptureTarget;
  matchedProjectId: string | null;
  matchedListId: string | null;
}

export interface VoiceCaptureConfirmDraft {
  target: VoiceCaptureTarget;
  title: string;
  description: string;
  dueOn: string | null;
  dueTime: string | null;
  todoPriority: CachedTodoPriority;
  projectPriority: VoiceCaptureProjectPriority;
  projectId: string | null;
  listId: string | null;
  checklist: string[];
}

export type VoiceCaptureValidationResult =
  | { ok: true; draft: VoiceCaptureConfirmDraft }
  | {
      ok: false;
      reason:
        | 'empty_title'
        | 'title_too_long'
        | 'body_too_long'
        | 'control_chars'
        | 'project_required'
        | 'invalid_due_date'
        | 'invalid_due_time'
        | 'checklist_too_long'
        | 'checklist_max_steps';
      max?: number;
    };

export interface VoiceCaptureSpeechTranscriptUpdate {
  finalTranscript: string;
  interimTranscript: string;
  combinedTranscript: string;
}

interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionResultListLike {
  readonly length: number;
  readonly [index: number]: SpeechRecognitionResultLike | undefined;
}

interface SpeechRecognitionEventLike {
  readonly resultIndex?: number | undefined;
  readonly results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionErrorEventLike {
  readonly error?: string | undefined;
  readonly message?: string | undefined;
}

export interface WebSpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives?: number | undefined;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type WebSpeechRecognitionCtor = new () => WebSpeechRecognitionLike;

export interface WebSpeechSession {
  readonly isSupported: boolean;
  start: (seedTranscript?: string) => boolean;
  stop: () => void;
  abort: () => void;
  dispose: () => void;
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_HM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const EM_OR_EN_DASH_RE = /[\u2013\u2014]/g;
const COMBINING_MARKS_RE = /[\u0300-\u036f]/g;

export function canUseVoiceCapture(role: string | null | undefined): boolean {
  return canUseTeamwork(role);
}

export function todoPriorityToProjectPriority(
  priority: CachedTodoPriority,
  explicit = true,
): VoiceCaptureProjectPriority {
  if (priority === 1) return 'urgent';
  if (priority === 2) return 'high';
  if (priority === 3) return 'medium';
  return explicit ? 'low' : 'none';
}

export function projectPriorityToTodoPriority(
  priority: VoiceCaptureProjectPriority | null | undefined,
): CachedTodoPriority {
  if (priority === 'urgent') return 1;
  if (priority === 'high') return 2;
  if (priority === 'medium') return 3;
  return 4;
}

export function voiceAiStateHintKey(aiState: VoiceCaptureAiState): MessageKey | null {
  switch (aiState) {
    case 'used':
      return 'teamwork.voice.taintedNotice';
    case 'off':
      return 'teamwork.voice.aiStateOff';
    case 'paused':
      return 'teamwork.voice.aiStatePaused';
    case 'forbidden':
      return 'teamwork.voice.aiStateForbidden';
    case 'budget':
      return 'teamwork.voice.aiStateBudget';
    case 'busy':
      return 'teamwork.voice.aiStateBusy';
    case 'refused':
      return 'teamwork.voice.aiStateRefused';
    case 'unavailable':
      return 'teamwork.voice.aiStateUnavailable';
    default:
      return null;
  }
}

function hasDisallowedControlChar(raw: string, allowNewlines: boolean): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (allowNewlines && (code === 0x0a || code === 0x0d || code === 0x09)) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function stripControlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    ) {
      out += ' ';
    } else {
      out += raw[i] ?? '';
    }
  }
  return out;
}

/** Hermes-safe Vietnamese diacritic folding (no Unicode property escapes). */
export function foldViAscii(text: string): string {
  return text
    .normalize('NFD')
    .replace(COMBINING_MARKS_RE, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

function isAsciiAlphaNum(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function normalizeLookupText(text: string): string {
  const folded = foldViAscii(text);
  let out = '';
  let prevSpace = true;
  for (let i = 0; i < folded.length; i += 1) {
    const ch = folded[i] ?? '';
    if (isAsciiAlphaNum(ch)) {
      out += ch;
      prevSpace = false;
    } else if (!prevSpace) {
      out += ' ';
      prevSpace = true;
    }
  }
  return out.trim();
}

function cleanFragment(raw: string, maxLen: number): string {
  const withCollapsedWhitespace = raw.replace(/\s+/g, ' ');
  return stripControlChars(withCollapsedWhitespace)
    .replace(EM_OR_EN_DASH_RE, '-')
    .replace(/^[\s,.;:!*•-]+/, '')
    .replace(/[\s,.;:-]+$/, '')
    .trim()
    .slice(0, maxLen)
    .trim();
}

function normalizeTranscript(raw: string): string {
  return stripControlChars(raw.normalize('NFC').replace(/\r\n?/g, '\n'))
    .replace(EM_OR_EN_DASH_RE, '-')
    .trim()
    .slice(0, VOICE_TRANSCRIPT_MAX)
    .trim();
}

/**
 * Builds an index mapping from folded ASCII string back to original UTF-16 indices so
 * matches on folded Vietnamese text can cleanly slice/remove spans in the original text.
 */
function foldWithIndexMap(original: string): { folded: string; map: number[] } {
  let folded = '';
  const map: number[] = [];
  for (let i = 0; i < original.length; i += 1) {
    const ch = original[i] ?? '';
    const f = foldViAscii(ch);
    for (let j = 0; j < f.length; j += 1) {
      folded += f[j] ?? '';
      map.push(i);
    }
  }
  return { folded, map };
}

function removeFoldedSpan(
  original: string,
  map: readonly number[],
  foldedStart: number,
  foldedEnd: number,
): string {
  if (foldedStart < 0 || foldedEnd <= foldedStart || foldedStart >= map.length) {
    return original;
  }
  const origStart = map[foldedStart] ?? 0;
  const origEnd = foldedEnd < map.length ? (map[foldedEnd] ?? original.length) : original.length;
  const before = original.slice(0, origStart);
  const after = original.slice(origEnd);
  return `${before} ${after}`.replace(/\s+/g, ' ').trim();
}

function isWordBoundaryAt(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  return !isAsciiAlphaNum(text[index - 1] ?? '') || !isAsciiAlphaNum(text[index] ?? '');
}

function dedupeChecklist(
  items: readonly string[],
  stripMarker: boolean,
): { items: string[]; overflow: string[] } {
  const out: string[] = [];
  const overflow: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    let text = raw.trim();
    if (stripMarker) {
      text = text.replace(/^(?:\[\s?[xX]?\s?\]\s*|[-*•]\s+|\d+[.)]\s+)/, '');
      const foldedLead = foldViAscii(text);
      const stepLead = /^(?:buoc|step)\s*\d+\s*[:.)-]?\s+/.exec(foldedLead);
      if (stepLead) {
        const { map } = foldWithIndexMap(text);
        const cutAt = map[stepLead[0].length] ?? text.length;
        text = text.slice(cutAt);
      }
    }
    const fullClean = cleanFragment(text, VOICE_DESCRIPTION_MAX);
    if (!fullClean) continue;
    const key = fullClean.normalize('NFC').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    if (out.length >= VOICE_CHECKLIST_MAX) {
      overflow.push(fullClean);
      continue;
    }
    if (fullClean.length > VOICE_CHECKLIST_ITEM_MAX) {
      const slice = fullClean.slice(0, VOICE_CHECKLIST_ITEM_MAX);
      const lastSpace = slice.lastIndexOf(' ');
      const stepText =
        lastSpace >= Math.floor(VOICE_CHECKLIST_ITEM_MAX * 0.6)
          ? slice.slice(0, lastSpace).trim()
          : slice.trim();
      out.push(stepText);
      overflow.push(fullClean);
    } else {
      out.push(fullClean);
    }
  }
  return { items: out, overflow };
}

/** Splits comma-separated checklist items without breaking numbers like 1,500. */
function splitChecklistCommaOrAnd(body: string): string[] {
  const parts: string[] = [];
  let current = '';
  const flush = () => {
    const t = current.trim();
    if (t) parts.push(t);
    current = '';
  };

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i] ?? '';
    if (ch === ',') {
      const prev = i > 0 ? (body[i - 1] ?? '') : '';
      const next = i + 1 < body.length ? (body[i + 1] ?? '') : '';
      const betweenDigits =
        prev >= '0' && prev <= '9' && next >= '0' && next <= '9';
      if (!betweenDigits) {
        flush();
        continue;
      }
    }
    current += ch;
  }
  flush();

  const expanded: string[] = [];
  for (const part of parts) {
    const { folded, map } = foldWithIndexMap(part);
    const conjRe = /\s+(?:va|and)\s+/g;
    let lastOrig = 0;
    let match = conjRe.exec(folded);
    while (match) {
      const segEnd = map[match.index] ?? part.length;
      const piece = part.slice(lastOrig, segEnd).trim();
      if (piece) expanded.push(piece);
      lastOrig = map[match.index + match[0].length] ?? part.length;
      match = conjRe.exec(folded);
    }
    const tail = part.slice(lastOrig).trim();
    if (tail) expanded.push(tail);
  }
  return expanded;
}

function splitSequentialSteps(body: string): {
  items: string[];
  overflow: string[];
  leadingPrefix: string;
} {
  const { folded, map } = foldWithIndexMap(body);
  const re = /(?:^|[\s,;.\n])(?:(?:buoc|step)\s*(\d+)\s*[:.)-]?|(\d+)\s*[.)])\s+/g;
  const starts: Array<{ matchStartOrig: number; contentStartOrig: number }> = [];
  let expected = 1;
  let m = re.exec(folded);
  while (m) {
    const num = Number(m[1] ?? m[2]);
    if (num === expected) {
      const matchStartOrig = map[m.index] ?? 0;
      const contentStartOrig = map[m.index + m[0].length] ?? body.length;
      starts.push({ matchStartOrig, contentStartOrig });
      expected += 1;
    }
    m = re.exec(folded);
  }
  if (starts.length < 2) return { items: [], overflow: [], leadingPrefix: '' };
  const leadingPrefix = body.slice(0, starts[0]!.matchStartOrig).trim();
  const items: string[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const cur = starts[i]!;
    const end = i + 1 < starts.length ? starts[i + 1]!.matchStartOrig : body.length;
    const seg = body.slice(cur.contentStartOrig, end).trim();
    if (seg) items.push(seg);
  }
  const deduped = dedupeChecklist(items, false);
  return { items: deduped.items, overflow: deduped.overflow, leadingPrefix };
}

function appendChecklistOverflow(baseDescription: string, overflow: readonly string[]): string {
  const base = baseDescription.trim();
  if (overflow.length === 0) return base.slice(0, VOICE_DESCRIPTION_MAX);
  const block = overflow.map((line) => `- ${line}`).join('\n');
  const combined = base ? `${base}\n\n${block}` : block;
  return combined.slice(0, VOICE_DESCRIPTION_MAX);
}

function isChecklistLine(line: string): boolean {
  if (/^(?:\[\s?[xX]?\s?\]\s*|[-*•]\s+|\d+[.)]\s+)/.test(line)) return true;
  const f = foldViAscii(line);
  return /^(?:buoc|step)\s*\d+/.test(f);
}

function extractChecklistAndBody(
  transcript: string,
  options?: { preserveNoteBody?: boolean },
): {
  header: string;
  description: string;
  checklist: string[];
} {
  // Private notes keep dictated lines, markers (e.g. [x]), duplicates, and ordering verbatim.
  if (options?.preserveNoteBody) {
    const rawLines = transcript.split('\n');
    const firstNonEmptyIdx = rawLines.findIndex((l) => l.trim().length > 0);
    if (firstNonEmptyIdx === -1) {
      return { header: '', description: '', checklist: [] };
    }
    const header = rawLines[firstNonEmptyIdx]?.trim() ?? '';
    const remaining = rawLines
      .slice(firstNonEmptyIdx + 1)
      .join('\n')
      .trim();
    return {
      header,
      description: remaining.slice(0, VOICE_DESCRIPTION_MAX),
      checklist: [],
    };
  }

  // 1. Check explicit inline checklist introducer (VI or EN) with strict trailing word boundary.
  const { folded, map } = foldWithIndexMap(transcript);
  {
    const cueRe =
      /(?:^|[\s,.;(\n])(bao gom cac buoc|gom cac buoc|bao gom|cac buoc|dau viec|danh sach kiem tra|checklist|subtasks|sub-tasks|action steps|steps)(?=$|[\s:,.;-])(?:\s*(?:sau day|sau|below)(?=$|[\s:,.;-]))?\s*([:,-])?\s*/g;
    let cueMatch = cueRe.exec(folded);
    while (cueMatch) {
      const cueWord = (cueMatch[1] ?? '').trim();
      const sep = cueMatch[2] ?? '';
      const isExplicitMultiWordCue =
        cueWord === 'bao gom cac buoc' || cueWord === 'gom cac buoc';
      const cueStartOrig = map[cueMatch.index] ?? 0;
      const cueWordFoldOffset = cueMatch[0].indexOf(cueWord);
      const cueWordEndFold =
        cueMatch.index +
        (cueWordFoldOffset >= 0 ? cueWordFoldOffset + cueWord.length : cueMatch[0].length);
      const cueWordEndOrig = map[cueWordEndFold] ?? transcript.length;
      const bodyStartOrig = map[cueMatch.index + cueMatch[0].length] ?? transcript.length;
      const hasNewlineAfterCue = transcript.slice(cueWordEndOrig, bodyStartOrig).includes('\n');
      const body = transcript.slice(bodyStartOrig).trim();
      if (body) {
        let extracted: { items: string[]; overflow: string[]; leadingPrefix: string } =
          splitSequentialSteps(body);
        if (extracted.items.length === 0) {
          const lines = body
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l.length > 0);
          const allLinesBullet = lines.length >= 2 && lines.every((l) => isChecklistLine(l));
          if (
            lines.length >= 2 &&
            (sep === ':' || isExplicitMultiWordCue || hasNewlineAfterCue || allLinesBullet)
          ) {
            extracted = { ...dedupeChecklist(lines, true), leadingPrefix: '' };
          } else if (lines.length === 1 && (sep === ':' || isExplicitMultiWordCue)) {
            if (body.includes(';')) {
              extracted = { ...dedupeChecklist(body.split(';'), true), leadingPrefix: '' };
            } else {
              const commaAnd = splitChecklistCommaOrAnd(body);
              if (commaAnd.length >= 2 || sep === ':') {
                extracted = { ...dedupeChecklist(commaAnd, true), leadingPrefix: '' };
              }
            }
          }
        }
        if (extracted.items.length > 0 && (sep === ':' || extracted.items.length >= 2)) {
          const beforeCue = transcript.slice(0, cueStartOrig).trim();
          const beforeLines = beforeCue
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l.length > 0);
          const firstBeforeLine = beforeLines[0] ?? '';
          const extraBeforeDesc = beforeLines.slice(1).join('\n');
          const cleanedPrefix = extracted.leadingPrefix.replace(/[\s,.;:-]+$/, '').trim();
          const header = [firstBeforeLine, cleanedPrefix].filter((p) => p.length > 0).join(' ');
          return {
            header,
            description: appendChecklistOverflow(extraBeforeDesc, extracted.overflow),
            checklist: extracted.items,
          };
        }
      }
      cueMatch = cueRe.exec(folded);
    }
  }

  // 2. Check multiline bullet/numbered lines after first line
  const lines = transcript
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length >= 2) {
    const rest = lines.slice(1);
    const bulletCount = rest.filter((line) => isChecklistLine(line)).length;
    if (bulletCount > 0 && bulletCount === rest.length) {
      const deduped = dedupeChecklist(rest, true);
      return {
        header: lines[0] ?? '',
        description: appendChecklistOverflow('', deduped.overflow),
        checklist: deduped.items,
      };
    }
    // Split mixed lines: bullet lines -> checklist, plain lines -> description
    const plainLines: string[] = [];
    const bulletLines: string[] = [];
    for (const line of rest) {
      if (isChecklistLine(line)) {
        bulletLines.push(line);
      } else {
        plainLines.push(line);
      }
    }
    if (bulletLines.length > 0) {
      const deduped = dedupeChecklist(bulletLines, true);
      return {
        header: lines[0] ?? '',
        description: appendChecklistOverflow(plainLines.join('\n'), deduped.overflow),
        checklist: deduped.items,
      };
    }
    return {
      header: lines[0] ?? '',
      description: rest.join('\n').slice(0, VOICE_DESCRIPTION_MAX),
      checklist: [],
    };
  }

  // 3. Inline sequential numbered steps ("Title: 1. a 2. b")
  const inlineSeq = splitSequentialSteps(transcript);
  if (inlineSeq.items.length >= 2) {
    const firstStepRe = /(?:^|[\s,;.\n])(?:(?:buoc|step)\s*1\b|1\s*[.)])\s+/;
    const m = firstStepRe.exec(folded);
    if (m && m.index > 0) {
      const header = transcript.slice(0, map[m.index] ?? 0).trim();
      if (header.length >= 3) {
        return {
          header,
          description: appendChecklistOverflow('', inlineSeq.overflow),
          checklist: inlineSeq.items,
        };
      }
    }
  }

  return { header: transcript, description: '', checklist: [] };
}

function dayOfWeekUtc(ymd: string): number {
  const m = YMD_RE.exec(ymd);
  if (!m) return 1;
  const d = new Date(0);
  d.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getUTCDay();
}

export interface VoicePendingRetryTracker {
  beginAttempt(): number;
  resolveKey(signature: string, mintKey: () => string): string;
  markAmbiguousTimeout(attemptSeq: number, signature: string): boolean;
  matchesPending(signature: string): boolean;
  pendingSignatures(): ReadonlySet<string>;
  clear(): void;
}

/**
 * Pure sequence-fenced tracker for ambiguous online voice-capture timeouts.
 * Keeps a Map<signature, idempotencyKey> and Set<signature> until success, Clear, unmount,
 * or org switch so reverting from an edited draft B back to timed-out draft A still reuses
 * A's original idempotencyKey and blocks duplicate offline enqueueing.
 */
export function createVoicePendingRetryTracker(): VoicePendingRetryTracker {
  let seq = 0;
  let pendingSet = new Set<string>();
  const keysBySignature = new Map<string, string>();
  return {
    beginAttempt() {
      return seq;
    },
    resolveKey(signature: string, mintKey: () => string) {
      const existing = keysBySignature.get(signature);
      if (existing) return existing;
      const fresh = mintKey();
      keysBySignature.set(signature, fresh);
      return fresh;
    },
    markAmbiguousTimeout(attemptSeq: number, signature: string) {
      if (attemptSeq !== seq) return false;
      pendingSet = new Set(pendingSet);
      pendingSet.add(signature);
      return true;
    },
    matchesPending(signature: string) {
      return pendingSet.has(signature);
    },
    pendingSignatures() {
      return pendingSet;
    },
    clear() {
      seq += 1;
      pendingSet = new Set<string>();
      keysBySignature.clear();
    },
  };
}

/** Deterministic signature identifying a voice-capture draft within a tenant scope. */
export function computeVoiceDraftSignature(
  scopeKey: string,
  draft: VoiceCaptureConfirmDraft,
): string {
  return JSON.stringify({
    scopeKey,
    target: draft.target,
    title: draft.title,
    description: draft.description,
    dueOn: draft.dueOn,
    dueTime: draft.dueTime,
    todoPriority: draft.todoPriority,
    projectPriority: draft.projectPriority,
    projectId: draft.projectId,
    listId: draft.listId,
    checklist: draft.checklist,
  });
}

function resolveNextWeekday(
  todayIso: string,
  targetDow: number,
  weekMode: 'auto' | 'next' | 'this' = 'auto',
): string {
  const currentDow = dayOfWeekUtc(todayIso);
  if (weekMode === 'this') {
    // Calculate relative to the current ISO week's Monday (Mon=0..Sun=6) so past days
    // in this week do not jump forward into next week.
    const daysSinceMon = currentDow === 0 ? 6 : currentDow - 1;
    const offsetFromMon = targetDow === 0 ? 6 : targetDow - 1;
    return addLocalDays(todayIso, offsetFromMon - daysSinceMon);
  }
  let delta = (targetDow - currentDow + 7) % 7;
  if (delta === 0) delta = 7;
  if (weekMode === 'next' && delta < 7) {
    // When user explicitly says "thu 5 tuan sau" / "next thursday", advance to next week's occurrence
    const daysToNextMonday = currentDow === 0 ? 1 : 8 - currentDow;
    const offsetFromMon = targetDow === 0 ? 6 : targetDow - 1;
    delta = daysToNextMonday + offsetFromMon;
  }
  return addLocalDays(todayIso, delta);
}

function hasNonAsciiChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 127) return true;
  }
  return false;
}

function sliceOriginalByFoldedSpan(
  original: string,
  map: readonly number[],
  foldedStart: number,
  foldedEnd: number,
): string {
  if (foldedStart < 0 || foldedEnd <= foldedStart || foldedStart >= map.length) {
    return '';
  }
  const origStart = map[foldedStart] ?? 0;
  const origEnd = foldedEnd < map.length ? (map[foldedEnd] ?? original.length) : original.length;
  return original.slice(origStart, origEnd);
}

function parseDueDateAndTime(
  text: string,
  todayIso: string,
  locale: 'vi' | 'en' = 'vi',
): { dueOn: string | null; dueTime: string | null; cleanedText: string } {
  let working = text;
  let dueOn: string | null = null;
  let dueTime: string | null = null;

  // 1. Parse optional time first into candidate state, but only strip time from title if a date is also found.
  let workingAfterTime = working;
  let timeHadExplicitPeriod = false;
  let explicitTimePeriod = '';
  let overnightRollover = false;
  let rawSpokenHour: number | null = null;
  let pendingKemMinutes = 0;
  {
    const { folded, map } = foldWithIndexMap(working);
    const workingHasDiacritics = hasNonAsciiChar(working);
    const vnPeriodAccentRe: Record<string, RegExp> = {
      sang: /^sáng$/i,
      trua: /^trưa$/i,
      chieu: /^chiều$/i,
      toi: /^tối$/i,
      dem: /^đêm$/i,
    };
    const strictDurationPrefixRe = /(?:^|[\s,])(?:trong|mat|het|duoc|for)$/;
    const approxDurationPrefixRe = /(?:^|[\s,])(khoang|about|in|after)$/;
    const vnTimeCuePrefixRe = /(?:^|[\s,])(han|truoc|vao)$/;
    const vnTimeCueAccentRe: Record<string, RegExp> = {
      han: /^hạn$/i,
      truoc: /^trước$/i,
      vao: /^vào$/i,
    };
    const timePatterns: ReadonlyArray<{ kind: 'colon' | 'vn' | 'ampm'; re: RegExp }> = [
      {
        kind: 'colon',
        re: /(?:^|[\s,])(?:luc\s+|at\s+|by\s+)?([01]?\d|2[0-3])\s*:\s*([0-5]\d)(?:\s*(a\.?m\.?|p\.?m\.?|sang|trua|chieu|toi|dem))?(?=$|[\s,.;!?])/g,
      },
      {
        kind: 'vn',
        re: /(?:^|[\s,])(?:luc\s+|at\s+)?([01]?\d|2[0-3])(?:h|\s+gio)(?:\s*(ruoi|kem\s+([1-5]?\d)(?:\s*phut)?|([0-5]\d)(?:\s*phut)?))?(?:\s*(sang|trua|chieu|toi|dem))?(?=$|[\s,.;!?])/g,
      },
      {
        kind: 'ampm',
        re: /(?:^|[\s,])(?:(?:at|by)\s+)?([1-9]|1[0-2])\s*(a\.?m\.?|p\.?m\.?)(?=$|[\s,.;!?])/g,
      },
    ];
    for (const { kind, re } of timePatterns) {
      re.lastIndex = 0;
      let m = re.exec(folded);
      let matched = false;
      while (m) {
        let spanStart = m.index + (m[0].startsWith(' ') || m[0].startsWith(',') ? 1 : 0);
        let spanEnd = m.index + m[0].length;

        // Guard strict durations ("trong 3 giờ", "mất 2 giờ") and accented non-"giờ" words ("giỏ", "gió")
        const beforeTime = folded.slice(0, spanStart).trimEnd();
        const origFullTime = sliceOriginalByFoldedSpan(working, map, spanStart, spanEnd);
        if (strictDurationPrefixRe.test(beforeTime)) {
          m = re.exec(folded);
          continue;
        }
        if (/\bgio\b/.test(m[0]) && workingHasDiacritics && !/(?:^|\s)giờ(?=$|[\s,.;!?])/i.test(origFullTime)) {
          m = re.exec(folded);
          continue;
        }

        let hour = Number(m[1]);
        let minute = 0;
        let kemMinutes = 0;
        let period = '';

        if (kind === 'colon') {
          minute = m[2] ? Number(m[2]) : 0;
          period = (m[3] ?? '').replace(/\./g, '');
        } else if (kind === 'ampm') {
          period = (m[2] ?? '').replace(/\./g, '');
        } else {
          // kind === 'vn': m[2] = 'ruoi' | 'kem N' | 'MM', m[3] = kem N, m[4] = MM, m[5] = period
          const sub = m[2] ?? '';
          if (sub === 'ruoi') {
            if (workingHasDiacritics && !/(?:^|\s)rưỡi(?=$|[\s,.;!?])/i.test(origFullTime)) {
              m = re.exec(folded);
              continue;
            }
            minute = 30;
          } else if (m[3]) {
            if (workingHasDiacritics && !/(?:^|\s)kém(?=$|[\s,.;!?])/i.test(origFullTime)) {
              m = re.exec(folded);
              continue;
            }
            kemMinutes = Number(m[3]);
          } else if (m[4]) {
            minute = Number(m[4]);
          }
          period = m[5] ?? '';
        }

        // Guard ASCII am/pm meridiems against diacritic-folded Vietnamese words (e.g. "2 ấm trà")
        if (period === 'am' || period === 'pm') {
          const rawPeriodToken = kind === 'colon' ? (m[3] ?? '') : (m[2] ?? '');
          const periodFoldStart = spanEnd - rawPeriodToken.length;
          const origPeriod = sliceOriginalByFoldedSpan(working, map, periodFoldStart, spanEnd).trim();
          if (hasNonAsciiChar(origPeriod)) {
            if (kind === 'ampm') {
              m = re.exec(folded);
              continue;
            }
            period = '';
            let trimmedEnd = periodFoldStart;
            while (trimmedEnd > spanStart && folded[trimmedEnd - 1] === ' ') {
              trimmedEnd -= 1;
            }
            spanEnd = trimmedEnd;
          }
        }

        // Guard ALL Vietnamese day periods ("đem" != "đêm", "tôi" != "tối", "sang" != "sáng", etc.)
        const expectedPeriodRe = vnPeriodAccentRe[period];
        if (period && expectedPeriodRe) {
          const periodFoldStart = spanEnd - period.length;
          const origPeriod = sliceOriginalByFoldedSpan(working, map, periodFoldStart, spanEnd).trim();
          if (
            (hasNonAsciiChar(origPeriod) || workingHasDiacritics) &&
            !expectedPeriodRe.test(origPeriod)
          ) {
            period = '';
            let trimmedEnd = periodFoldStart;
            while (trimmedEnd > spanStart && folded[trimmedEnd - 1] === ' ') {
              trimmedEnd -= 1;
            }
            spanEnd = trimmedEnd;
          }
        }

        // Guard approximate prefixes ("khoảng", "about", "after", "in"): skip as duration when
        // no day period or am/pm is present, and consume "khoảng"/"about"/"after" when a clock period is present.
        const approxMatch = approxDurationPrefixRe.exec(beforeTime);
        if (approxMatch?.[1]) {
          if (period.length === 0) {
            m = re.exec(folded);
            continue;
          }
          if (approxMatch[1] !== 'in') {
            const approxLead = approxMatch[0].startsWith(' ') || approxMatch[0].startsWith(',') ? 1 : 0;
            spanStart = approxMatch.index + approxLead;
          }
        } else if (kind === 'colon' || kind === 'vn') {
          // Consume leading Vietnamese time cue ("hạn", "trước", "vào") so phrases like
          // "Nộp báo cáo trước 5h chiều mai" or "Họp vào 3h chiều mai" leave clean titles.
          const cueBefore = vnTimeCuePrefixRe.exec(beforeTime);
          if (cueBefore?.[1]) {
            const cueLead = cueBefore[0].startsWith(' ') || cueBefore[0].startsWith(',') ? 1 : 0;
            const cueFoldStart = cueBefore.index + cueLead;
            const cueOrig = sliceOriginalByFoldedSpan(
              working,
              map,
              cueFoldStart,
              cueFoldStart + cueBefore[1].length,
            ).trim();
            const expectedCueRe = vnTimeCueAccentRe[cueBefore[1]];
            if (
              !workingHasDiacritics ||
              (expectedCueRe !== undefined && expectedCueRe.test(cueOrig))
            ) {
              spanStart = cueFoldStart;
            }
          }
        }

        const spokenBaseHour = hour;
        timeHadExplicitPeriod = period.length > 0;
        explicitTimePeriod = period;
        if (period === 'trua') {
          if (hour >= 1 && hour <= 2) hour += 12;
        } else if (period === 'pm' || period === 'chieu') {
          if (hour >= 1 && hour < 12) hour += 12;
        } else if (period === 'toi') {
          if (hour === 12) hour = 0;
          else if (hour >= 1 && hour < 12) hour += 12;
        } else if (period === 'dem') {
          if (hour === 12) hour = 0;
          else if (hour >= 6 && hour <= 11) hour += 12;
        } else if (period === 'am' || period === 'sang') {
          if (hour === 12) hour = 0;
        }

        if (kemMinutes >= 1 && kemMinutes <= 59) {
          const baseTotal = (hour === 0 ? 24 : hour) * 60 - kemMinutes;
          const normalizedTotal = ((baseTotal % 1440) + 1440) % 1440;
          hour = Math.floor(normalizedTotal / 60);
          minute = normalizedTotal % 60;
        }

        rawSpokenHour = spokenBaseHour;
        pendingKemMinutes = kemMinutes;

        // Midnight and after-midnight small hours (00:00..05:59) attached to "đêm"/"tối"
        // belong to the night of the named day, rolling the calendar date forward by +1 day.
        overnightRollover = (period === 'toi' || period === 'dem') && hour >= 0 && hour <= 5;

        if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
          dueTime = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
          // Handle "3h chiều nay" / "3h chiều mai" / "12h đêm nay" / "12h tối mai"
          if (
            period === 'sang' ||
            period === 'trua' ||
            period === 'chieu' ||
            period === 'toi' ||
            period === 'dem'
          ) {
            const afterTime = folded.slice(spanEnd);
            const dayFollow = /^\s+(mai|nay)(?=$|[\s,.;!?])/.exec(afterTime);
            if (dayFollow?.[1]) {
              const followOrig = sliceOriginalByFoldedSpan(
                working,
                map,
                spanEnd,
                spanEnd + dayFollow[0].length,
              );
              if (!hasNonAsciiChar(followOrig)) {
                spanEnd += dayFollow[0].length;
                const baseDay = dayFollow[1] === 'mai' ? addLocalDays(todayIso, 1) : todayIso;
                const resolvedDay = overnightRollover ? addLocalDays(baseDay, 1) : baseDay;
                const validDay = validateDueDateYmd(resolvedDay);
                if (validDay.ok) {
                  dueOn = validDay.ymd;
                }
              }
            }
          }
          const candidate = removeFoldedSpan(working, map, spanStart, spanEnd);
          if (cleanFragment(candidate, VOICE_DESCRIPTION_MAX).length > 0) {
            workingAfterTime = candidate;
          }
          if (dueOn !== null) {
            return { dueOn, dueTime, cleanedText: workingAfterTime };
          }
          matched = true;
          break;
        }
        m = re.exec(folded);
      }
      if (matched) break;
    }
  }

  // 2. Date extraction on workingAfterTime (falls back to original working if no date found)
  const { folded, map } = foldWithIndexMap(workingAfterTime);
  const dateHasDiacritics = hasNonAsciiChar(workingAfterTime);
  const leadingDatePeriodAccentRe: Record<'sang' | 'trua' | 'chieu' | 'toi' | 'dem', RegExp> = {
    sang: /^sáng$/i,
    trua: /^trưa$/i,
    chieu: /^chiều$/i,
    toi: /^tối$/i,
    dem: /^đêm$/i,
  };

  const applyDatePeriodToDueTime = (
    datePeriod: 'sang' | 'trua' | 'chieu' | 'toi' | 'dem' | null,
  ) => {
    if (!datePeriod || !dueTime) return;
    const parts = dueTime.split(':');
    const currentHh = Number(parts[0]);
    if (timeHadExplicitPeriod) {
      // Roll overnight when an explicit early-morning/midnight time ("12:30am", "1am", "0h sáng")
      // is paired with a night date ("tonight", "đêm nay", "đêm mai").
      if (
        (datePeriod === 'toi' || datePeriod === 'dem') &&
        (explicitTimePeriod === 'am' || explicitTimePeriod === 'sang') &&
        !Number.isNaN(currentHh) &&
        currentHh >= 0 &&
        currentHh <= 5 &&
        dueOn
      ) {
        const next = validateDueDateYmd(addLocalDays(dueOn, 1));
        if (next.ok) dueOn = next.ymd;
      }
      return;
    }
    let hh = rawSpokenHour !== null ? rawSpokenHour : currentHh;
    let mmNum = pendingKemMinutes > 0 ? 0 : Number(parts[1] ?? '0');
    if (Number.isNaN(hh) || Number.isNaN(mmNum)) return;
    let rolledOver = false;
    if (datePeriod === 'trua' && hh >= 1 && hh <= 2) {
      hh += 12;
    } else if (datePeriod === 'chieu' && hh >= 1 && hh < 12) {
      hh += 12;
    } else if (datePeriod === 'toi') {
      if (hh === 0 || hh === 12) {
        hh = 0;
        rolledOver = true;
      } else if (hh >= 1 && hh < 12) {
        hh += 12;
      }
    } else if (datePeriod === 'dem') {
      if (hh === 0 || hh === 12) {
        hh = 0;
        rolledOver = true;
      } else if (hh >= 6 && hh <= 11) {
        hh += 12;
      } else if (hh >= 1 && hh <= 5) {
        rolledOver = true;
      }
    } else if (datePeriod === 'sang' && hh === 12) {
      hh = 0;
    }
    if (pendingKemMinutes >= 1 && pendingKemMinutes <= 59) {
      const baseTotal = (hh === 0 ? 24 : hh) * 60 - pendingKemMinutes;
      const normalizedTotal = ((baseTotal % 1440) + 1440) % 1440;
      hh = Math.floor(normalizedTotal / 60);
      mmNum = normalizedTotal % 60;
      if (hh >= 6) rolledOver = false;
    }
    dueTime = `${String(hh).padStart(2, '0')}:${String(mmNum).padStart(2, '0')}`;
    if (rolledOver && dueOn) {
      const next = validateDueDateYmd(addLocalDays(dueOn, 1));
      if (next.ok) dueOn = next.ymd;
    }
  };

  const consumeLeadingDatePeriod = (
    start: number,
  ): { expandedStart: number; datePeriod: 'sang' | 'trua' | 'chieu' | 'toi' | 'dem' | null } => {
    const before = folded.slice(0, start);
    const m = /(?:^|[\s,])(?:(?:han|truoc|vao)\s+)?(sang|trua|chieu|toi|dem)\s+$/.exec(before);
    if (!m?.[1]) return { expandedStart: start, datePeriod: null };
    const periodWord = m[1] as 'sang' | 'trua' | 'chieu' | 'toi' | 'dem';
    const leadOffset = m[0].startsWith(' ') || m[0].startsWith(',') ? 1 : 0;
    const expandedStart = m.index + leadOffset;
    const periodFoldStart = start - (before.length - before.trimEnd().length) - periodWord.length;
    const origPeriod = sliceOriginalByFoldedSpan(
      workingAfterTime,
      map,
      periodFoldStart,
      periodFoldStart + periodWord.length,
    ).trim();
    if (
      (hasNonAsciiChar(origPeriod) || dateHasDiacritics) &&
      !leadingDatePeriodAccentRe[periodWord].test(origPeriod)
    ) {
      return { expandedStart: start, datePeriod: null };
    }
    return { expandedStart, datePeriod: periodWord };
  };

  const tryApplyDate = (
    ymd: string | null,
    start: number,
    end: number,
    explicitPeriod: 'sang' | 'trua' | 'chieu' | 'toi' | 'dem' | null = null,
    checkLeadingPeriod = true,
  ): boolean => {
    if (!ymd) return false;
    const valid = validateDueDateYmd(ymd);
    if (!valid.ok) return false;
    const finalYmd = overnightRollover ? addLocalDays(valid.ymd, 1) : valid.ymd;
    const finalValid = validateDueDateYmd(finalYmd);
    if (!finalValid.ok) return false;
    dueOn = finalValid.ymd;

    let effectiveStart = start;
    let resolvedPeriod = explicitPeriod;
    if (checkLeadingPeriod) {
      const lead = consumeLeadingDatePeriod(start);
      if (lead.datePeriod) {
        effectiveStart = lead.expandedStart;
        if (!resolvedPeriod) resolvedPeriod = lead.datePeriod;
      }
    }

    const candidate = removeFoldedSpan(workingAfterTime, map, effectiveStart, end);
    if (cleanFragment(candidate, VOICE_DESCRIPTION_MAX).length > 0) {
      working = candidate;
    } else {
      working = workingAfterTime;
    }
    applyDatePeriodToDueTime(resolvedPeriod);
    return true;
  };

  // 2a. Explicit ISO YYYY-MM-DD
  {
    const isoRe = /(?:^|[\s,])(?:ngay\s+|han\s+|on\s+|by\s+)?(\d{4}-\d{2}-\d{2})(?=$|[\s,.;:!?])/;
    const m = isoRe.exec(folded);
    if (m?.[1]) {
      const offset = m[0].startsWith(' ') || m[0].startsWith(',') ? 1 : 0;
      if (tryApplyDate(m[1], m.index + offset, m.index + m[0].length)) {
        return { dueOn, dueTime, cleanedText: working };
      }
    }
  }

  // 2b. Explicit DD/MM/YYYY, Vietnamese spoken "ngày D tháng M [năm YYYY]", or cued DD/MM
  // (all run BEFORE weekday matching so "thứ 2 ngày 4 tháng 1" resolves to Jan 4, not this Monday)
  {
    const consumeLeadingVnWeekday = (start: number): number => {
      const before = folded.slice(0, start);
      const wm =
        /(?:^|[\s,])(?:(?:han|truoc|vao)\s+)?(?:(thu)\s+(2|3|4|5|6|7|hai|ba|tu|bon|nam|sau|bay)|t([2-7])|(chu nhat|cn))[\s,]+$/.exec(
          before,
        );
      if (!wm) return start;
      const wOffset = wm[0].startsWith(' ') || wm[0].startsWith(',') ? 1 : 0;
      const wStart = wm.index + wOffset;
      const wOrig = sliceOriginalByFoldedSpan(workingAfterTime, map, wStart, start).trim();
      if (dateHasDiacritics) {
        if (
          wm[1] &&
          !/(?:^|[\s,])(?:(?:hạn|trước|vào)\s+)?thứ\s+(?:[2-7]|hai|ba|tư|bốn|năm|sáu|bảy)/i.test(
            wOrig,
          )
        ) {
          return start;
        }
        if (wm[4] === 'chu nhat' && !/chủ nhật/i.test(wOrig)) {
          return start;
        }
      }
      return wStart;
    };

    const dmyFullRe =
      /(?:^|[\s,])(?:ngay\s+|han\s+|truoc\s+|vao\s+|by\s+|on\s+)?([0-3]?\d)[/-]([01]?\d)[/-](\d{4})(?=$|[\s,.;:!?])/;
    const fullMatch = dmyFullRe.exec(folded);
    if (fullMatch?.[1] && fullMatch[2] && fullMatch[3]) {
      const dd = Number(fullMatch[1]);
      const mm = Number(fullMatch[2]);
      const yyyy = Number(fullMatch[3]);
      const candidateYmd = `${String(yyyy).padStart(4, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
      const offset = fullMatch[0].startsWith(' ') || fullMatch[0].startsWith(',') ? 1 : 0;
      const spanStart = consumeLeadingVnWeekday(fullMatch.index + offset);
      if (tryApplyDate(candidateYmd, spanStart, fullMatch.index + fullMatch[0].length)) {
        return { dueOn, dueTime, cleanedText: working };
      }
    }

    const vnSpokenDateRe =
      /(?:^|[\s,])(?:(han|truoc|vao)\s+)?(?:(ngay)\s+)?([0-3]?\d)\s+thang\s+([01]?\d)(?:\s+nam\s+(\d{4}))?(?=$|[\s,.;:!?])/g;
    const vnSpokenAccentRe =
      /^(?:(?:hạn|trước|vào)\s+)?(?:ngày\s+)?[0-3]?\d\s+tháng\s+[01]?\d(?:\s+năm\s+\d{4})?$/i;
    const spokenUnitAfterRe =
      /^\s*(?:lan|trieu|tr|nghin|ngan|ty|ti|k|dong|vnd|usd|ngay|thang|nam|cai|chiec|bo|phan|trang|buoc|gio|phut)(?=$|[\s,.;!?])/;
    let spokenMatch = vnSpokenDateRe.exec(folded);
    while (spokenMatch) {
      if (spokenMatch[3] && spokenMatch[4]) {
        const offset = spokenMatch[0].startsWith(' ') || spokenMatch[0].startsWith(',') ? 1 : 0;
        const rawSpanStart = spokenMatch.index + offset;
        const spanEnd = spokenMatch.index + spokenMatch[0].length;
        const origSpan = sliceOriginalByFoldedSpan(
          workingAfterTime,
          map,
          rawSpanStart,
          spanEnd,
        ).trim();
        const spanStart = consumeLeadingVnWeekday(rawSpanStart);
        const hasLeadingWeekday = spanStart < rawSpanStart;
        const hasDateCue =
          Boolean(spokenMatch[1]) ||
          Boolean(spokenMatch[2]) ||
          Boolean(spokenMatch[5]) ||
          hasLeadingWeekday;
        const afterSpoken = folded.slice(spanEnd);
        if (
          hasDateCue &&
          !spokenUnitAfterRe.test(afterSpoken) &&
          (!(hasNonAsciiChar(origSpan) || dateHasDiacritics) || vnSpokenAccentRe.test(origSpan))
        ) {
          const dd = Number(spokenMatch[3]);
          const mm = Number(spokenMatch[4]);
          const explicitYear = spokenMatch[5] ? Number(spokenMatch[5]) : null;
          const todayYear = Number(todayIso.slice(0, 4)) || 2026;
          let resolved = `${String(explicitYear ?? todayYear).padStart(4, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
          if (explicitYear === null && validateDueDateYmd(resolved).ok && resolved < todayIso) {
            const nextYearYmd = `${String(todayYear + 1).padStart(4, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
            if (validateDueDateYmd(nextYearYmd).ok) {
              resolved = nextYearYmd;
            }
          }
          if (tryApplyDate(resolved, spanStart, spanEnd)) {
            return { dueOn, dueTime, cleanedText: working };
          }
        }
      }
      spokenMatch = vnSpokenDateRe.exec(folded);
    }

    const dmyCueRe =
      /(?:^|[\s,])(ngay\s+|han\s+|truoc\s+|vao\s+|by\s+|on\s+)([0-3]?\d)\/([01]?\d)(?=$|[\s,.;:!?])/;
    const cueMatch = dmyCueRe.exec(folded);
    if (cueMatch?.[2] && cueMatch[3]) {
      const dd = Number(cueMatch[2]);
      const mm = Number(cueMatch[3]);
      const todayYear = Number(todayIso.slice(0, 4)) || 2026;
      let resolved = `${String(todayYear).padStart(4, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
      if (validateDueDateYmd(resolved).ok && resolved < todayIso) {
        const nextYearYmd = `${String(todayYear + 1).padStart(4, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
        if (validateDueDateYmd(nextYearYmd).ok) {
          resolved = nextYearYmd;
        }
      }
      const offset = cueMatch[0].startsWith(' ') || cueMatch[0].startsWith(',') ? 1 : 0;
      const spanStart = consumeLeadingVnWeekday(cueMatch.index + offset);
      if (tryApplyDate(resolved, spanStart, cueMatch.index + cueMatch[0].length)) {
        return { dueOn, dueTime, cleanedText: working };
      }
    }
  }

  // 2c. Day-level relative VI/EN keywords ("day after tomorrow" before "tomorrow", "cuoi tuan sau" before "cuoi tuan")
  const dayRelativeMatchers: ReadonlyArray<{
    re: RegExp;
    accentedAllowRe: RegExp;
    resolve: () => string;
    datePeriod?: 'sang' | 'trua' | 'chieu' | 'toi' | 'dem';
  }> = [
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:day after tomorrow|ngay kia|ngay mot)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:day after tomorrow|ngày kia|ngày mốt)$/i,
      resolve: () => addLocalDays(todayIso, 2),
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:chieu hom nay|chieu nay)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:chiều hôm nay|chiều nay)$/i,
      resolve: () => todayIso,
      datePeriod: 'chieu',
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:toi hom nay|toi nay|tonight)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:tối hôm nay|tối nay|tonight)$/i,
      resolve: () => todayIso,
      datePeriod: 'toi',
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:dem hom nay|dem nay)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:đêm hôm nay|đêm nay)$/i,
      resolve: () => todayIso,
      datePeriod: 'dem',
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:trua hom nay|trua nay)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:trưa hôm nay|trưa nay)$/i,
      resolve: () => todayIso,
      datePeriod: 'trua',
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:sang hom nay|sang nay)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:sáng hôm nay|sáng nay)$/i,
      resolve: () => todayIso,
      datePeriod: 'sang',
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:hom nay|today)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:hôm nay|today)$/i,
      resolve: () => todayIso,
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:chieu mai|chieu ngay mai)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:chiều mai|chiều ngày mai)$/i,
      resolve: () => addLocalDays(todayIso, 1),
      datePeriod: 'chieu',
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:toi mai|toi ngay mai)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:tối mai|tối ngày mai)$/i,
      resolve: () => addLocalDays(todayIso, 1),
      datePeriod: 'toi',
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:dem mai|dem ngay mai)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:đêm mai|đêm ngày mai)$/i,
      resolve: () => addLocalDays(todayIso, 1),
      datePeriod: 'dem',
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:trua mai|trua ngay mai)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:trưa mai|trưa ngày mai)$/i,
      resolve: () => addLocalDays(todayIso, 1),
      datePeriod: 'trua',
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:sang mai|sang ngay mai)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:sáng mai|sáng ngày mai)$/i,
      resolve: () => addLocalDays(todayIso, 1),
      datePeriod: 'sang',
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:ngay mai|tomorrow)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:ngày mai|tomorrow)$/i,
      resolve: () => addLocalDays(todayIso, 1),
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:cuoi tuan sau|cuoi tuan toi|next weekend)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:cuối tuần sau|cuối tuần tới|next weekend)$/i,
      resolve: () => {
        const dow = dayOfWeekUtc(todayIso);
        const daysToNextSat = dow === 6 ? 7 : dow === 0 ? 6 : 6 - dow + 7;
        return addLocalDays(todayIso, daysToNextSat);
      },
    },
    {
      re: /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:cuoi tuan|this weekend|weekend)(?=$|[\s,.;:!?])/g,
      accentedAllowRe: /^(?:hạn\s+|trước\s+|by\s+)?(?:cuối tuần|this weekend|weekend)$/i,
      resolve: () => {
        const dow = dayOfWeekUtc(todayIso);
        if (dow === 6) return addLocalDays(todayIso, 1);
        if (dow === 0) return todayIso;
        return addLocalDays(todayIso, 6 - dow);
      },
    },
  ];
  const dateTextHasDiacritics = hasNonAsciiChar(workingAfterTime);
  for (const item of dayRelativeMatchers) {
    item.re.lastIndex = 0;
    let m = item.re.exec(folded);
    while (m) {
      const offset = m[0].startsWith(' ') || m[0].startsWith(',') ? 1 : 0;
      const spanStart = m.index + offset;
      const spanEnd = m.index + m[0].length;
      const origSpan = sliceOriginalByFoldedSpan(workingAfterTime, map, spanStart, spanEnd).trim();
      // Strict accented allowlist: rejects "tới nay", "ngày một", "khuyến mãi", "tôi mai", etc.
      if ((hasNonAsciiChar(origSpan) || dateTextHasDiacritics) && !item.accentedAllowRe.test(origSpan)) {
        m = item.re.exec(folded);
        continue;
      }
      if (
        tryApplyDate(
          item.resolve(),
          spanStart,
          spanEnd,
          item.datePeriod ?? null,
          item.datePeriod === undefined,
        )
      ) {
        return { dueOn, dueTime, cleanedText: working };
      }
      m = item.re.exec(folded);
    }
  }

  // 2d. Vietnamese weekdays BEFORE generic "tuan sau": thu 2..thu 7, thu hai..bay, t2..t7, chu nhat, cn
  {
    const vnWeekdayMap: Record<string, number> = {
      '2': 1,
      hai: 1,
      '3': 2,
      ba: 2,
      '4': 3,
      tu: 3,
      bon: 3,
      '5': 4,
      nam: 4,
      '6': 5,
      sau: 5,
      '7': 6,
      bay: 6,
    };
    const vnRe =
      /(?:^|[\s,])(?:han\s+|truoc\s+|vao\s+)?(?:(thu)\s+(2|3|4|5|6|7|hai|ba|tu|bon|nam|sau|bay)|t([2-7])|(chu nhat|cn))(?:\s+(tuan sau|tuan toi|tuan nay|toi|nay))?(?=$|[\s,.;:!?])/g;
    const textHasDiacritics = hasNonAsciiChar(workingAfterTime);
    const amountUnitAfterRe =
      /^\s*(?:trieu|tr|nghin|ngan|ty|ti|k|dong|vnd|usd|ngay|thang|nam|cai|chiec|bo|phan|trang|buoc|gio|phut)(?=$|[\s,.;!?])/;
    let m = vnRe.exec(folded);
    while (m) {
      let targetDow: number | null = null;
      if (m[2]) targetDow = vnWeekdayMap[m[2]] ?? null;
      else if (m[3]) targetDow = vnWeekdayMap[m[3]] ?? null;
      else if (m[4]) targetDow = 0;

      if (targetDow !== null) {
        const offset = m[0].startsWith(' ') || m[0].startsWith(',') ? 1 : 0;
        const spanStart = m.index + offset;
        const spanEnd = m.index + m[0].length;

        let effectiveSpanEnd = spanEnd;
        let effectiveSuffix: string | undefined = m[5];
        let trailingPeriod: 'toi' | null = null;
        // Validate accented weekday suffixes BEFORE using suffix as a date-context signal
        // (prevents "Thứ 6 Tuấn tới giao hàng" or "Họp T5 Tuấn tới" from consuming person name "Tuấn").
        if (effectiveSuffix === 'toi') {
          const suffixOrig = sliceOriginalByFoldedSpan(
            workingAfterTime,
            map,
            spanEnd - 3,
            spanEnd,
          ).trim();
          if (/^tối$/i.test(suffixOrig)) {
            trailingPeriod = 'toi';
          } else if (/^tới$/i.test(suffixOrig) || !textHasDiacritics) {
            // Keep "tới" (or unaccented "toi") as weekday modifier.
          } else {
            // Pronoun "tôi" or other accented word: do not consume it as a weekday suffix.
            let trimmedEnd = spanEnd - 3;
            while (trimmedEnd > spanStart && folded[trimmedEnd - 1] === ' ') {
              trimmedEnd -= 1;
            }
            effectiveSpanEnd = trimmedEnd;
            effectiveSuffix = undefined;
          }
        } else if (effectiveSuffix === 'nay') {
          const suffixOrig = sliceOriginalByFoldedSpan(
            workingAfterTime,
            map,
            spanEnd - 3,
            spanEnd,
          ).trim();
          if (/^này$/i.test(suffixOrig) || !textHasDiacritics) {
            // Keep "này" (or unaccented "nay") as upcoming weekday modifier.
          } else {
            let trimmedEnd = spanEnd - 3;
            while (trimmedEnd > spanStart && folded[trimmedEnd - 1] === ' ') {
              trimmedEnd -= 1;
            }
            effectiveSpanEnd = trimmedEnd;
            effectiveSuffix = undefined;
          }
        } else if (
          effectiveSuffix === 'tuan sau' ||
          effectiveSuffix === 'tuan toi' ||
          effectiveSuffix === 'tuan nay'
        ) {
          const suffixOrig = sliceOriginalByFoldedSpan(
            workingAfterTime,
            map,
            spanEnd - effectiveSuffix.length,
            spanEnd,
          ).trim();
          const expectedSuffixRe =
            effectiveSuffix === 'tuan sau'
              ? /^tuần sau$/i
              : effectiveSuffix === 'tuan toi'
                ? /^tuần tới$/i
                : /^tuần này$/i;
          if (
            (hasNonAsciiChar(suffixOrig) || textHasDiacritics) &&
            !expectedSuffixRe.test(suffixOrig)
          ) {
            let trimmedEnd = spanEnd - effectiveSuffix.length;
            while (trimmedEnd > spanStart && folded[trimmedEnd - 1] === ' ') {
              trimmedEnd -= 1;
            }
            effectiveSpanEnd = trimmedEnd;
            effectiveSuffix = undefined;
          }
        }

        let rejected = false;
        if (m[4] === 'chu nhat' && textHasDiacritics) {
          // Guard "hình chữ nhật" (rectangle) from folding into "chủ nhật" (Sunday).
          const origBase = sliceOriginalByFoldedSpan(
            workingAfterTime,
            map,
            spanStart,
            effectiveSpanEnd,
          );
          if (!/chủ nhật/i.test(origBase)) {
            rejected = true;
          }
        }
        if (!rejected && (m[3] || m[4] === 'cn')) {
          // Guard short abbreviations ("T5" = month 5, "CN" = branch) unless accompanied by date/time context.
          const hasDateCue = /(?:^|[\s,])(?:han|truoc|vao)\s+/.test(m[0]);
          const hasLeadingPeriod = consumeLeadingDatePeriod(spanStart).datePeriod !== null;
          if (!hasDateCue && !hasLeadingPeriod && !effectiveSuffix && dueTime === null) {
            rejected = true;
          }
        }
        if (!rejected && m[1]) {
          // Guard "Thu 5 triệu tiền hàng", "Sắp xếp thứ tự", and ordinal phrases ("lần thứ hai", "bên thứ ba"):
          // 1) In accented Vietnamese text, require exact "thứ" AND valid weekday second token
          //    (digit 2-7 or hai|ba|tư|bốn|năm|sáu|bảy; rejects "tự" in "thứ tự").
          // 2) Reject ordinal nouns before "thứ <day>" (e.g. "lần thứ hai", "bên thứ ba", "bước thứ 2").
          // 3) Only apply money/unit guard when the original word is NOT accented "thứ"
          //    (so "Thứ 5 bộ phận kho kiểm hàng" still parses Thursday cleanly).
          const origSpan = sliceOriginalByFoldedSpan(
            workingAfterTime,
            map,
            spanStart,
            effectiveSpanEnd,
          );
          const thuPairMatch =
            /(?:^|[\s,])(?:hạn\s+|trước\s+|vào\s+|han\s+|truoc\s+|vao\s+)?([^\s,]+)\s+([^\s,.;!?]+)/i.exec(
              origSpan,
            );
          const origThuWord = thuPairMatch?.[1]?.trim() ?? '';
          const origDayWord = thuPairMatch?.[2]?.trim() ?? '';
          const isAccentedThu = /^thứ$/i.test(origThuWord);
          if (textHasDiacritics) {
            if (!isAccentedThu || !/^(?:[2-7]|hai|ba|tư|bốn|năm|sáu|bảy)$/i.test(origDayWord)) {
              rejected = true;
            }
          }
          if (!rejected) {
            const beforeSpan = folded.slice(0, spanStart).trimEnd();
            if (
              /(?:^|[\s,.;:(])(?:lan|buoc|vong|quy|nam|thang|nguoi|ben|hang|muc|trang|phan|cau|dot|ky|tuan|ngay)$/.test(
                beforeSpan,
              )
            ) {
              rejected = true;
            }
          }
          const afterSpan = folded.slice(effectiveSpanEnd);
          if (!rejected && !isAccentedThu && amountUnitAfterRe.test(afterSpan)) {
            rejected = true;
          }
        }

        if (!rejected) {
          const weekMode: 'auto' | 'next' | 'this' =
            effectiveSuffix === 'tuan sau' || effectiveSuffix === 'tuan toi'
              ? 'next'
              : effectiveSuffix === 'tuan nay'
                ? 'this'
                : 'auto';
          if (
            tryApplyDate(
              resolveNextWeekday(todayIso, targetDow, weekMode),
              spanStart,
              effectiveSpanEnd,
              trailingPeriod,
            )
          ) {
            return { dueOn, dueTime, cleanedText: working };
          }
        }
      }
      m = vnRe.exec(folded);
    }
  }

  // 2e. English weekdays: full names work in any locale (ASCII-only); 3-letter abbrevs ONLY when locale === 'en'
  {
    const enFullWeekdayMap: Record<string, number> = {
      monday: 1,
      tuesday: 2,
      wednesday: 3,
      thursday: 4,
      friday: 5,
      saturday: 6,
      sunday: 0,
    };
    const enAbbrevWeekdayMap: Record<string, number> = {
      mon: 1,
      tue: 2,
      tues: 2,
      wed: 3,
      thu: 4,
      thur: 4,
      thurs: 4,
      fri: 5,
      sat: 6,
      sun: 0,
    };
    const enRe =
      locale === 'en'
        ? /(?:^|[\s,])(?:(by|on)\s+)?(?:(next|this)\s+)?(monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat|sunday|sun)(?:\s+(next week|this week))?(?=$|[\s,.;:!?])/g
        : /(?:^|[\s,])(?:(by|on)\s+)?(?:(next|this)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(next week|this week))?(?=$|[\s,.;:!?])/g;
    let m = enRe.exec(folded);
    while (m) {
      if (m[3]) {
        const offset = m[0].startsWith(' ') || m[0].startsWith(',') ? 1 : 0;
        const spanStart = m.index + offset;
        const spanEnd = m.index + m[0].length;
        const origSpan = sliceOriginalByFoldedSpan(workingAfterTime, map, spanStart, spanEnd);
        const token = m[3];
        const targetDow = enFullWeekdayMap[token] ?? enAbbrevWeekdayMap[token];
        // Guard English everyday words "sat" (verb) and "sun" (noun) unless accompanied by date/time context,
        // and skip proper-noun event names like "Black Friday" and "Cyber Monday".
        const beforeSpan = folded.slice(0, spanStart).trimEnd();
        const isProperEventName =
          (token === 'friday' && /(?:^|[\s,(])black$/.test(beforeSpan)) ||
          (token === 'monday' && /(?:^|[\s,(])cyber$/.test(beforeSpan));
        const isAmbiguousEnAbbrev = token === 'sat' || token === 'sun';
        const hasEnDateContext =
          Boolean(m[1]) || Boolean(m[2]) || Boolean(m[4]) || dueTime !== null;
        // Reject Vietnamese diacritic words (e.g. "món", "sát", "thư", "thử")
        if (
          targetDow !== undefined &&
          !isProperEventName &&
          !hasNonAsciiChar(origSpan) &&
          (!isAmbiguousEnAbbrev || hasEnDateContext)
        ) {
          const weekMode: 'auto' | 'next' | 'this' =
            m[2] === 'next' || m[4] === 'next week'
              ? 'next'
              : m[2] === 'this' || m[4] === 'this week'
                ? 'this'
                : 'auto';
          if (
            tryApplyDate(
              resolveNextWeekday(todayIso, targetDow, weekMode),
              spanStart,
              spanEnd,
            )
          ) {
            return { dueOn, dueTime, cleanedText: working };
          }
        }
      }
      m = enRe.exec(folded);
    }
  }

  // 2f. Generic "tuan sau" / "next week" AFTER specific weekdays (strict accent guard rejects person name "Tuấn")
  {
    const nextWeekRe =
      /(?:^|[\s,])(?:han\s+|truoc\s+|by\s+)?(?:tuan sau|tuan toi|next week)(?=$|[\s,.;:!?])/g;
    const textHasDiacritics = hasNonAsciiChar(workingAfterTime);
    const nextWeekAccentRe = /^(?:hạn\s+|trước\s+|by\s+)?(?:tuần sau|tuần tới|next week)$/i;
    let m = nextWeekRe.exec(folded);
    while (m) {
      const offset = m[0].startsWith(' ') || m[0].startsWith(',') ? 1 : 0;
      const spanStart = m.index + offset;
      const spanEnd = m.index + m[0].length;
      const origSpan = sliceOriginalByFoldedSpan(workingAfterTime, map, spanStart, spanEnd).trim();
      if ((hasNonAsciiChar(origSpan) || textHasDiacritics) && !nextWeekAccentRe.test(origSpan)) {
        m = nextWeekRe.exec(folded);
        continue;
      }
      if (tryApplyDate(nextMondayFrom(todayIso), spanStart, spanEnd)) {
        return { dueOn, dueTime, cleanedText: working };
      }
      m = nextWeekRe.exec(folded);
    }
  }

  // 2g. Cued "mai" only (requires explicit date cue "han mai" / "truoc mai", never bare name "chi Mai")
  {
    const cuedMaiRe = /(?:^|[\s,])(?:han\s+|truoc\s+)mai(?=$|[\s,.;:!?])/;
    const m = cuedMaiRe.exec(folded);
    if (m) {
      const offset = m[0].startsWith(' ') || m[0].startsWith(',') ? 1 : 0;
      const spanStart = m.index + offset;
      const spanEnd = m.index + m[0].length;
      const origSpan = sliceOriginalByFoldedSpan(workingAfterTime, map, spanStart, spanEnd);
      if (!/mãi|mái|mại/i.test(origSpan)) {
        if (tryApplyDate(addLocalDays(todayIso, 1), spanStart, spanEnd)) {
          return { dueOn, dueTime, cleanedText: working };
        }
      }
    }
  }

  // No date found: preserve original text (including any time phrase like "luc 14h30") and return dueTime: null.
  return { dueOn: null, dueTime: null, cleanedText: working };
}

function parsePriority(
  text: string,
  locale: 'vi' | 'en' = 'vi',
): {
  todoPriority: CachedTodoPriority;
  projectPriority: VoiceCaptureProjectPriority;
  hasExplicitPriority: boolean;
  cleanedText: string;
} {
  const { folded, map } = foldWithIndexMap(text);
  const textHasDiacritics = hasNonAsciiChar(text);
  const rules: ReadonlyArray<{
    re: RegExp;
    accentedAllowRe: RegExp;
    enAllowRe?: RegExp;
    todoPriority: CachedTodoPriority;
    projectPriority: VoiceCaptureProjectPriority;
  }> = [
    {
      re: /(?:^|[\s,([!])(?:p1|uu tien cao nhat|khan cap|khan|gap|urgent|asap)(?=$|[\s,.)\]!?:;])/g,
      accentedAllowRe: /^(?:p1|ưu tiên cao nhất|khẩn cấp|khẩn|gấp|urgent|asap)$/i,
      enAllowRe: /^(?:p1|urgent|asap|ưu tiên cao nhất|khẩn cấp|khẩn|gấp)$/i,
      todoPriority: 1,
      projectPriority: 'urgent',
    },
    {
      re: /(?:^|[\s,([!])(?:p2|uu tien cao|quan trong|high priority|priority high|important)(?=$|[\s,.)\]!?:;])/g,
      accentedAllowRe: /^(?:p2|ưu tiên cao|quan trọng|high priority|priority high|important)$/i,
      todoPriority: 2,
      projectPriority: 'high',
    },
    {
      re: /(?:^|[\s,([!])(?:p3|uu tien trung binh|muc trung binh|uu tien vua|medium priority|priority medium)(?=$|[\s,.)\]!?:;])/g,
      accentedAllowRe:
        /^(?:p3|ưu tiên trung bình|mức trung bình|ưu tiên vừa|medium priority|priority medium)$/i,
      todoPriority: 3,
      projectPriority: 'medium',
    },
    {
      re: /(?:^|[\s,([!])(?:p4|uu tien thap|low priority|priority low)(?=$|[\s,.)\]!?:;])/g,
      accentedAllowRe: /^(?:p4|ưu tiên thấp|low priority|priority low)$/i,
      todoPriority: 4,
      projectPriority: 'low',
    },
  ];

  for (const rule of rules) {
    rule.re.lastIndex = 0;
    let m = rule.re.exec(folded);
    while (m) {
      const first = m[0][0] ?? '';
      const offset =
        first === ' ' || first === ',' || first === '(' || first === '[' || first === '!' ? 1 : 0;
      const spanStart = m.index + offset;
      const spanEnd = m.index + m[0].length;
      const beforePriority = folded.slice(0, spanStart).trimEnd();
      if (
        /(?:^|[\s,.;:(])(?:khong|chua|not|non)(?:\s+(?:can|qua|phai|he|that su|really|very|too))?$/.test(
          beforePriority,
        )
      ) {
        m = rule.re.exec(folded);
        continue;
      }
      const origSpan = sliceOriginalByFoldedSpan(text, map, spanStart, spanEnd).trim();
      const foldedSpan = folded.slice(spanStart, spanEnd).trim();
      // Guard multiplier phrases like "gấp đôi", "gấp hai lần", "gấp năm lần", "gấp rưỡi", "gấp nhiều lần", "gấp 3 lần"
      if (foldedSpan === 'gap') {
        const afterPriority = folded.slice(spanEnd);
        if (
          /^\s+(?:doi|ba|boi|ruoi|nhieu|hai|bon|tam|chin|muoi|(?:nam|sau|bay)\s+lan|\d+(?:[.,]\d+)?(?:\s*lan)?)(?=$|[\s,.;!?])/.test(
            afterPriority,
          )
        ) {
          m = rule.re.exec(folded);
          continue;
        }
      }
      // Reject English "gap" when locale === 'en', and reject unaccented "khan"/"gap" inside
      // diacritic-bearing Vietnamese ("hàng khan hiếm", "Gặp khách hàng A").
      if (locale === 'en' && rule.enAllowRe && !rule.enAllowRe.test(origSpan)) {
        m = rule.re.exec(folded);
        continue;
      }
      if ((hasNonAsciiChar(origSpan) || textHasDiacritics) && !rule.accentedAllowRe.test(origSpan)) {
        m = rule.re.exec(folded);
        continue;
      }
      // Keep "quan trọng" and "important" inside the title when used as adjectives
      // (e.g. "Gặp khách hàng quan trọng", "Review important contract"), stripping them
      // only when set off as a standalone cue at the start or end.
      let shouldStrip = true;
      if (foldedSpan === 'quan trong' || foldedSpan === 'important') {
        const beforeOrig = text.slice(0, map[spanStart] ?? 0).trim();
        const afterOrig = text.slice(map[spanEnd] ?? text.length).trim();
        const standaloneStart =
          (beforeOrig === '' && /^[,:;!)\]-]/.test(afterOrig)) ||
          (beforeOrig !== '' && /^[(![-]+$/.test(beforeOrig));
        const standaloneEnd =
          (afterOrig === '' || /^[)\]!.,;?-]+$/.test(afterOrig)) &&
          beforeOrig.length > 0 &&
          /[,:;([-]$/.test(beforeOrig);
        shouldStrip = standaloneStart || standaloneEnd;
      }
      const candidate = shouldStrip ? removeFoldedSpan(text, map, spanStart, spanEnd) : text;
      const cleanedText =
        cleanFragment(candidate, VOICE_DESCRIPTION_MAX).length > 0 ? candidate : text;
      return {
        todoPriority: rule.todoPriority,
        projectPriority: rule.projectPriority,
        hasExplicitPriority: true,
        cleanedText,
      };
    }
  }

  return {
    todoPriority: 4,
    projectPriority: 'none',
    hasExplicitPriority: false,
    cleanedText: text,
  };
}

function matchCandidateByCue(
  text: string,
  candidates: readonly VoiceCaptureCandidate[],
  cuePrefixes: readonly string[],
): { matchedId: string | null; cleanedText: string } {
  if (candidates.length === 0) return { matchedId: null, cleanedText: text };
  const { folded, map } = foldWithIndexMap(text);

  // Sort longest candidate name first so specific names win over prefixes.
  const sorted = [...candidates]
    .map((c) => ({ id: c.id, norm: normalizeLookupText(c.name) }))
    .filter((c) => c.norm.length >= 2)
    .sort((a, b) => b.norm.length - a.norm.length);

  for (const cue of cuePrefixes) {
    let searchFrom = 0;
    while (searchFrom < folded.length) {
      const idx = folded.indexOf(cue, searchFrom);
      if (idx === -1) break;
      searchFrom = idx + cue.length;
      if (!isWordBoundaryAt(folded, idx)) continue;

      const afterCue = idx + cue.length;
      let cursor = afterCue;
      while (cursor < folded.length && (folded[cursor] === ' ' || folded[cursor] === ':')) {
        cursor += 1;
      }

      for (const candidate of sorted) {
        const slice = folded.slice(cursor, cursor + candidate.norm.length + 12);
        const normSlice = normalizeLookupText(slice);
        if (
          normSlice === candidate.norm ||
          normSlice.startsWith(`${candidate.norm} `)
        ) {
          // Find approximate end in folded string covering candidate.norm words
          let endPos = cursor;
          let matchedChars = 0;
          const targetNoSpace = candidate.norm.replace(/ /g, '');
          while (endPos < folded.length && matchedChars < targetNoSpace.length) {
            const ch = folded[endPos] ?? '';
            if (isAsciiAlphaNum(ch)) {
              if (ch === targetNoSpace[matchedChars]) {
                matchedChars += 1;
              } else {
                break;
              }
            }
            endPos += 1;
          }
          if (matchedChars === targetNoSpace.length && isWordBoundaryAt(folded, endPos)) {
            const stripped = removeFoldedSpan(text, map, idx, endPos);
            return {
              matchedId: candidate.id,
              cleanedText:
                cleanFragment(stripped, VOICE_TITLE_MAX).length > 0 ? stripped : text,
            };
          }
        }
      }
    }
  }

  return { matchedId: null, cleanedText: text };
}

/**
 * Pure-TS zero-dependency offline VI/EN heuristic parser for mobile voice/transcript capture.
 * Extracts target hint (todo / project_task / note), title, due date/time, priority,
 * project/list candidate match, and checklist lines. Works 100% offline with zero AI calls.
 */
export function parseVoiceCaptureTranscript(
  rawTranscript: string,
  options: {
    todayIso: string;
    locale?: 'vi' | 'en';
    projects?: readonly VoiceCaptureCandidate[];
    lists?: readonly VoiceCaptureCandidate[];
    defaultTarget?: VoiceCaptureTarget;
    forcedTarget?: VoiceCaptureTarget;
    canCreateProjectTask?: boolean;
  },
): VoiceCaptureParsedDraft {
  const defaultFallbackTarget: VoiceCaptureTarget = options.forcedTarget ?? options.defaultTarget ?? 'todo';
  const transcript = normalizeTranscript(rawTranscript);
  if (!transcript) {
    return {
      transcript: '',
      title: '',
      description: '',
      dueOn: null,
      dueTime: null,
      todoPriority: 4,
      projectPriority: 'none',
      hasExplicitPriority: false,
      checklist: [],
      suggestedTarget: defaultFallbackTarget,
      matchedProjectId: null,
      matchedListId: null,
    };
  }

  const firstRawLine = transcript.split('\n')[0]?.trim() ?? '';
  const hasLeadingNoteCue =
    (options.forcedTarget === undefined || options.forcedTarget === 'note') &&
    /^(?:ghi chu|luu y|y tuong|note|memo)\s*[:,-]\s*/.test(foldViAscii(firstRawLine));
  const isNoteIntent =
    options.forcedTarget === 'note' ||
    (options.forcedTarget === undefined && options.defaultTarget === 'note') ||
    hasLeadingNoteCue;

  const { header, description, checklist } = extractChecklistAndBody(transcript, {
    preserveNoteBody: isNoteIntent,
  });
  let working = header || transcript.split('\n')[0] || transcript;
  let suggestedTarget: VoiceCaptureTarget = defaultFallbackTarget;
  let matchedProjectId: string | null = null;
  let matchedListId: string | null = null;

  // 1. Detect explicit private note intent at the beginning (always strip "Ghi chú:" prefix if note)
  if (options.forcedTarget === undefined || options.forcedTarget === 'note') {
    const { folded, map } = foldWithIndexMap(working);
    const noteLeadRe = /^(?:ghi chu|luu y|y tuong|note|memo)\s*[:,-]\s*/;
    const m = noteLeadRe.exec(folded);
    if (m) {
      suggestedTarget = 'note';
      const cutAt = map[m[0].length] ?? working.length;
      const remainder = working.slice(cutAt).trim();
      if (remainder.length > 0) {
        working = remainder;
      }
    }
  }

  const effectiveIsNote = options.forcedTarget === 'note' || suggestedTarget === 'note';

  // 2. Match writable project or personal list candidate cues (skipped when forced to note)
  if (!effectiveIsNote) {
    const allowProjectTarget =
      options.forcedTarget !== 'todo' && options.canCreateProjectTask !== false;
    const projectMatch = allowProjectTarget
      ? matchCandidateByCue(working, options.projects ?? [], [
          'cho du an',
          'trong du an',
          'du an',
          'for project',
          'in project',
          'project',
        ])
      : { matchedId: null, cleanedText: working };
    if (projectMatch.matchedId) {
      if (!options.forcedTarget) suggestedTarget = 'project_task';
      matchedProjectId = projectMatch.matchedId;
      working = projectMatch.cleanedText;
    } else if (options.forcedTarget !== 'project_task') {
      const listMatch = matchCandidateByCue(working, options.lists ?? [], [
        'vao danh sach',
        'danh sach',
        'in list',
        'list',
      ]);
      if (listMatch.matchedId) {
        if (!options.forcedTarget) suggestedTarget = 'todo';
        matchedListId = listMatch.matchedId;
        working = listMatch.cleanedText;
      }
    }
  }

  // 3. Extract priority (skipped for notes so dictated text is never lost)
  const priorityResult = effectiveIsNote
    ? {
        todoPriority: 4 as CachedTodoPriority,
        projectPriority: 'none' as VoiceCaptureProjectPriority,
        hasExplicitPriority: false,
        cleanedText: working,
      }
    : parsePriority(working, options.locale ?? 'vi');
  working = priorityResult.cleanedText;

  // 4. Extract due date and optional time (skipped for notes so dictated dates/times are never stripped)
  const dueResult = effectiveIsNote
    ? { dueOn: null, dueTime: null, cleanedText: working }
    : parseDueDateAndTime(working, options.todayIso, options.locale ?? 'vi');
  working = dueResult.cleanedText;

  const maxTitleLen = suggestedTarget === 'note' ? VOICE_NOTE_TITLE_MAX : VOICE_TITLE_MAX;
  const fullCleaned =
    cleanFragment(working, VOICE_DESCRIPTION_MAX) ||
    cleanFragment(header || transcript, VOICE_DESCRIPTION_MAX);

  let cleanedTitle = fullCleaned;
  let finalDescription = description.trim();
  if (fullCleaned.length > maxTitleLen) {
    const slice = fullCleaned.slice(0, maxTitleLen);
    const lastSpace = slice.lastIndexOf(' ');
    cleanedTitle =
      lastSpace >= Math.floor(maxTitleLen * 0.6) ? slice.slice(0, lastSpace).trim() : slice.trim();
    finalDescription = finalDescription ? `${fullCleaned}\n\n${finalDescription}` : fullCleaned;
  }

  return {
    transcript,
    title: cleanedTitle,
    description: finalDescription.slice(0, VOICE_DESCRIPTION_MAX),
    dueOn: dueResult.dueOn,
    dueTime: dueResult.dueOn ? dueResult.dueTime : null,
    todoPriority: priorityResult.todoPriority,
    projectPriority: priorityResult.projectPriority,
    hasExplicitPriority: priorityResult.hasExplicitPriority,
    checklist,
    suggestedTarget,
    matchedProjectId,
    matchedListId,
  };
}

/** Appends checklist items (and optional offline due time) without silent truncation. */
export function formatBodyWithChecklist(
  description: string,
  checklist: readonly string[],
  options?: { offlineDueTime?: string | null },
): string {
  const cleanDesc = description.replace(/\r\n?/g, '\n').trim();
  const cleanSteps = checklist
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .slice(0, VOICE_CHECKLIST_MAX);
  const parts: string[] = [];
  if (cleanDesc) parts.push(cleanDesc);
  if (options?.offlineDueTime && TIME_HM_RE.test(options.offlineDueTime.trim())) {
    parts.push(`[${options.offlineDueTime.trim()}]`);
  }
  if (cleanSteps.length > 0) {
    parts.push(cleanSteps.map((s) => `- [ ] ${s}`).join('\n'));
  }
  return parts.join('\n\n');
}

/** Validates an editable voice-capture draft before explicit human-confirmed creation. */
export function validateVoiceCaptureDraft(
  draft: VoiceCaptureConfirmDraft,
  options?: { requireProjectSelection?: boolean; checkCombinedBody?: boolean; offlineDueTime?: string | null },
): VoiceCaptureValidationResult {
  const maxTitle = draft.target === 'note' ? VOICE_NOTE_TITLE_MAX : VOICE_TITLE_MAX;
  const maxDesc = draft.target === 'project_task' ? VOICE_DESCRIPTION_MAX : MAX_OFFLINE_CAPTURE_BODY_LEN;

  if (
    hasDisallowedControlChar(draft.title, false) ||
    hasDisallowedControlChar(draft.description, true)
  ) {
    return { ok: false, reason: 'control_chars' };
  }

  const title = draft.title.trim();
  if (title.length === 0) {
    return { ok: false, reason: 'empty_title' };
  }
  if (title.length > maxTitle) {
    return { ok: false, reason: 'title_too_long', max: maxTitle };
  }

  const description = draft.description.replace(/\r\n?/g, '\n').trim();
  if (description.length > maxDesc) {
    return { ok: false, reason: 'body_too_long', max: maxDesc };
  }

  if (draft.target === 'project_task' && options?.requireProjectSelection && !draft.projectId?.trim()) {
    return { ok: false, reason: 'project_required' };
  }

  let validatedDueOn: string | null = null;
  if (draft.target !== 'note' && draft.dueOn && draft.dueOn.trim().length > 0) {
    const dueCheck = validateDueDateYmd(draft.dueOn);
    if (!dueCheck.ok) {
      return { ok: false, reason: 'invalid_due_date' };
    }
    validatedDueOn = dueCheck.ymd;
  }

  let validatedDueTime: string | null = null;
  if (validatedDueOn && draft.dueTime && draft.dueTime.trim().length > 0) {
    const trimmedTime = draft.dueTime.trim();
    if (!TIME_HM_RE.test(trimmedTime)) {
      return { ok: false, reason: 'invalid_due_time' };
    }
    validatedDueTime = trimmedTime;
  }

  if (draft.checklist.length > VOICE_CHECKLIST_MAX) {
    return { ok: false, reason: 'checklist_max_steps', max: VOICE_CHECKLIST_MAX };
  }

  const cleanChecklist: string[] = [];
  for (const rawStep of draft.checklist) {
    if (hasDisallowedControlChar(rawStep, false)) {
      return { ok: false, reason: 'control_chars' };
    }
    const trimmedStep = rawStep.replace(/\s+/g, ' ').trim();
    if (!trimmedStep) continue;
    if (trimmedStep.length > VOICE_CHECKLIST_ITEM_MAX) {
      return { ok: false, reason: 'checklist_too_long', max: VOICE_CHECKLIST_ITEM_MAX };
    }
    cleanChecklist.push(trimmedStep);
  }

  if (options?.checkCombinedBody || draft.target === 'note') {
    const combined = formatBodyWithChecklist(description, cleanChecklist, {
      offlineDueTime: options?.offlineDueTime,
    });
    if (combined.length > MAX_OFFLINE_CAPTURE_BODY_LEN) {
      return { ok: false, reason: 'body_too_long', max: MAX_OFFLINE_CAPTURE_BODY_LEN };
    }
  }

  return {
    ok: true,
    draft: {
      target: draft.target,
      title,
      description,
      dueOn: validatedDueOn,
      dueTime: validatedDueTime,
      todoPriority: draft.todoPriority,
      projectPriority: draft.projectPriority,
      projectId: draft.target === 'project_task' ? (draft.projectId?.trim() || null) : null,
      listId: draft.target === 'todo' ? (draft.listId?.trim() || null) : null,
      checklist: cleanChecklist,
    },
  };
}

function tzOffsetMsAt(instantMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(instantMs));
  const num = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? '0');
  const d = new Date(0);
  d.setUTCFullYear(num('year'), num('month') - 1, num('day'));
  d.setUTCHours(num('hour'), num('minute'), num('second'), 0);
  return d.getTime() - instantMs;
}

/**
 * Converts a local YYYY-MM-DD and optional HH:MM (default 17:00, matching web Wave 36D)
 * into an ISO 8601 UTC datetime string in the given IANA timezone.
 */
export function dueYmdTimeToIsoDatetime(
  ymd: string,
  dueTime: string | null | undefined,
  timeZone: string = DEFAULT_TEAMWORK_TIME_ZONE,
): string | null {
  const validated = validateDueDateYmd(ymd);
  if (!validated.ok) return null;
  const [yStr, mStr, dStr] = validated.ymd.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const safeTime = dueTime && TIME_HM_RE.test(dueTime.trim()) ? dueTime.trim() : '17:00';
  const [hStr, minStr] = safeTime.split(':');
  const hour = Number(hStr);
  const minute = Number(minStr);
  const safeTz = timeZone.trim() || DEFAULT_TEAMWORK_TIME_ZONE;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, 0, 0);
  const guessUtc = d.getTime();
  try {
    const offset1 = tzOffsetMsAt(guessUtc, safeTz);
    const refined = guessUtc - offset1;
    const offset2 = tzOffsetMsAt(refined, safeTz);
    return new Date(guessUtc - offset2).toISOString();
  } catch {
    return `${validated.ymd}T${safeTime}:00.000Z`;
  }
}

// ---------------------------------------------------------------------------
// Feature-detected Web Speech API adapter (Expo Web / browser runtimes)
// ---------------------------------------------------------------------------

export function voiceSpeechLocaleFor(locale: string | null | undefined): VoiceCaptureSpeechLocale {
  if (typeof locale === 'string' && locale.trim().toLowerCase().startsWith('en')) {
    return 'en-US';
  }
  return 'vi-VN';
}

function resolveSpeechRecognitionCtor(win?: unknown): WebSpeechRecognitionCtor | null {
  const host = (win ?? globalThis) as
    | {
        SpeechRecognition?: unknown;
        webkitSpeechRecognition?: unknown;
      }
    | null
    | undefined;
  if (!host || typeof host !== 'object') return null;
  const ctor = host.SpeechRecognition ?? host.webkitSpeechRecognition;
  return typeof ctor === 'function' ? (ctor as WebSpeechRecognitionCtor) : null;
}

export function isWebSpeechRecognitionSupported(win?: unknown): boolean {
  return resolveSpeechRecognitionCtor(win) !== null;
}

function mapSpeechErrorCode(
  code: string | undefined,
): 'permission_denied' | 'no_speech' | 'network' | 'error' {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
    case 'audio-capture':
      return 'permission_denied';
    case 'no-speech':
      return 'no_speech';
    case 'network':
      return 'network';
    default:
      return 'error';
  }
}

function joinSpeechSegments(a: string, b: string): string {
  const left = a.trim();
  const right = b.trim();
  if (!left) return right;
  if (!right) return left;
  return `${left} ${right}`;
}

export function createWebSpeechSession(options: {
  lang: VoiceCaptureSpeechLocale;
  initialTranscript?: string;
  windowRef?: unknown;
  onStateChange: (state: VoiceCaptureSpeechState) => void;
  onTranscript: (update: VoiceCaptureSpeechTranscriptUpdate) => void;
}): WebSpeechSession {
  const ctor = resolveSpeechRecognitionCtor(options.windowRef);
  let recognition: WebSpeechRecognitionLike | null = null;
  let disposed = false;
  let intentionalStop = false;
  let lastErrorState: 'permission_denied' | 'no_speech' | 'network' | 'error' | null = null;
  let seedFinal = options.initialTranscript?.trim() ?? '';

  const detach = (instance: WebSpeechRecognitionLike | null) => {
    if (!instance) return;
    instance.onstart = null;
    instance.onresult = null;
    instance.onerror = null;
    instance.onend = null;
  };

  const stopInternal = (mode: 'stop' | 'abort') => {
    intentionalStop = true;
    const cur = recognition;
    if (!cur) return;
    try {
      if (mode === 'abort') cur.abort();
      else cur.stop();
    } catch {
      // Ignore InvalidStateError when recognition is already stopped.
    }
  };

  return {
    isSupported: ctor !== null,
    start(seedTranscript?: string): boolean {
      if (disposed) return false;
      if (!ctor) {
        options.onStateChange('unsupported');
        return false;
      }
      if (recognition) {
        detach(recognition);
        stopInternal('abort');
        recognition = null;
      }

      seedFinal = seedTranscript !== undefined ? seedTranscript.trim() : '';
      intentionalStop = false;
      lastErrorState = null;

      let instance: WebSpeechRecognitionLike;
      try {
        instance = new ctor();
      } catch {
        options.onStateChange('unsupported');
        return false;
      }

      instance.lang = options.lang;
      instance.continuous = true;
      instance.interimResults = true;
      instance.maxAlternatives = 1;

      instance.onstart = () => {
        if (disposed || recognition !== instance) return;
        options.onStateChange('listening');
      };

      instance.onresult = (event) => {
        if (disposed || recognition !== instance) return;
        let finalChunk = '';
        let interimChunk = '';
        for (let i = 0; i < event.results.length; i += 1) {
          const item = event.results[i];
          const piece = typeof item?.[0]?.transcript === 'string' ? item[0].transcript.trim() : '';
          if (!piece) continue;
          if (item?.isFinal) {
            finalChunk = joinSpeechSegments(finalChunk, piece);
          } else {
            interimChunk = joinSpeechSegments(interimChunk, piece);
          }
        }
        const finalTranscript = joinSpeechSegments(seedFinal, finalChunk);
        const combinedTranscript = joinSpeechSegments(finalTranscript, interimChunk);
        options.onTranscript({ finalTranscript, interimTranscript: interimChunk, combinedTranscript });
      };

      instance.onerror = (event) => {
        if (disposed || recognition !== instance) return;
        if (intentionalStop && event.error === 'aborted') return;
        const mapped = mapSpeechErrorCode(event.error);
        lastErrorState = mapped;
        options.onStateChange(mapped);
      };

      instance.onend = () => {
        if (disposed || recognition !== instance) return;
        detach(instance);
        recognition = null;
        if (lastErrorState === null) {
          options.onStateChange('idle');
        }
      };

      recognition = instance;
      try {
        instance.start();
        return true;
      } catch {
        detach(instance);
        recognition = null;
        options.onStateChange('error');
        return false;
      }
    },
    stop() {
      stopInternal('stop');
    },
    abort() {
      stopInternal('abort');
      if (recognition) {
        detach(recognition);
        recognition = null;
      }
    },
    dispose() {
      disposed = true;
      stopInternal('abort');
      if (recognition) {
        detach(recognition);
        recognition = null;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Clipboard Paste Helper (Native RN Clipboard + Web Clipboard fallback)
// ---------------------------------------------------------------------------

export async function readClipboardText(deps?: {
  getClipboardString?: () => Promise<string>;
}): Promise<string | null> {
  if (deps?.getClipboardString) {
    try {
      const value = await deps.getClipboardString();
      if (typeof value === 'string' && value.trim().length > 0) {
        return value;
      }
    } catch {
      // Fall through to web clipboard fallback.
    }
  }
  const navClipboard = (
    globalThis as { navigator?: { clipboard?: { readText?: () => Promise<string> } } }
  ).navigator?.clipboard;
  if (navClipboard && typeof navClipboard.readText === 'function') {
    try {
      const value = await navClipboard.readText();
      if (typeof value === 'string' && value.trim().length > 0) {
        return value;
      }
    } catch {
      return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Strongly-typed LudyClient RPC wrappers (0 new backend RPCs)
// ---------------------------------------------------------------------------

/** Loads caller-scoped writable projects and personal to-do lists (zero AI spend). */
export async function loadVoiceCaptureContextFromServer(params: {
  client: Pick<VoiceCaptureClient, 'projects'>;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<VoiceCaptureContextApiResult>> {
  try {
    const value = await params.client.projects.voiceCapture.context({});
    return { ok: true, value };
  } catch (error) {
    const kind = classifyTeamworkError(error);
    if (kind === 'auth' || kind === 'mfa') {
      params.onKernelError?.(error);
    }
    const { code, message } = readErrorCodeAndStatus(error);
    return { ok: false, kind, code, message: message || null };
  }
}

/**
 * Calls metered @Vy structuring ONLY on explicit user tap.
 * Degrades fail-closed to deterministic parsing when AI is off, paused, over budget, or forbidden.
 */
export async function structureVoiceTranscriptOnServer(params: {
  client: Pick<VoiceCaptureClient, 'projects'>;
  transcript: string;
  locale: 'vi' | 'en';
  timeZone: string;
  preferredTarget: VoiceCaptureTarget;
  preferredProjectId?: string | null;
  preferredListId?: string | null;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<VoiceCaptureStructureApiResult>> {
  try {
    const trimmed = params.transcript.trim().slice(0, VOICE_TRANSCRIPT_MAX);
    const rpcTarget =
      params.preferredTarget === 'todo' || params.preferredTarget === 'project_task'
        ? params.preferredTarget
        : undefined;
    const value = await params.client.projects.voiceCapture.structure({
      transcript: trimmed,
      locale: params.locale,
      timeZone: params.timeZone,
      ...(rpcTarget ? { preferredTarget: rpcTarget } : {}),
      preferredProjectId: params.preferredProjectId || null,
      preferredListId: params.preferredListId || null,
    });
    return { ok: true, value };
  } catch (error) {
    const kind = classifyTeamworkError(error);
    if (kind === 'auth' || kind === 'mfa') {
      params.onKernelError?.(error);
    }
    const { code, message } = readErrorCodeAndStatus(error);
    return { ok: false, kind, code, message: message || null };
  }
}

/**
 * Explicitly creates a human-confirmed project task (or org task when no project is chosen).
 * Never invoked automatically; always carries a stable client idempotencyKey.
 */
export async function createConfirmedProjectTaskOnServer(params: {
  client: Pick<VoiceCaptureClient, 'projects' | 'tasks'>;
  projectId: string | null;
  title: string;
  description: string;
  dueOn: string | null;
  dueTime: string | null;
  timeZone: string;
  projectPriority: VoiceCaptureProjectPriority;
  checklist: readonly string[];
  idempotencyKey: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<{ taskId: string; projectId: string | null }>> {
  try {
    const dueIso = params.dueOn
      ? dueYmdTimeToIsoDatetime(params.dueOn, params.dueTime, params.timeZone)
      : null;
    const cleanChecklist = params.checklist
      .map((s) => s.trim().slice(0, VOICE_CHECKLIST_ITEM_MAX))
      .filter((s) => s.length > 0)
      .slice(0, VOICE_CHECKLIST_MAX)
      .map((text) => ({ text, done: false }));
    const cleanDesc = params.description.trim().slice(0, VOICE_DESCRIPTION_MAX);

    if (params.projectId) {
      const created = await params.client.projects.createTask({
        projectId: params.projectId,
        title: params.title.trim().slice(0, VOICE_TITLE_MAX),
        ...(cleanDesc ? { description: cleanDesc } : {}),
        assigneePositionId: null,
        ...(dueIso ? { due: dueIso } : {}),
        priority: params.projectPriority,
        ...(cleanChecklist.length > 0 ? { checklist: cleanChecklist } : {}),
        idempotencyKey: params.idempotencyKey,
      });
      return { ok: true, value: { taskId: created.taskId, projectId: created.projectId } };
    }

    const created = await params.client.tasks.create({
      title: params.title.trim().slice(0, VOICE_TITLE_MAX),
      ...(cleanDesc ? { description: cleanDesc } : {}),
      assigneePositionId: null,
      ...(dueIso ? { due: dueIso } : {}),
      ...(cleanChecklist.length > 0 ? { checklist: cleanChecklist } : {}),
      idempotencyKey: params.idempotencyKey,
    });
    return { ok: true, value: { taskId: created.taskId, projectId: null } };
  } catch (error) {
    const kind = classifyTeamworkError(error);
    if (kind === 'auth' || kind === 'mfa') {
      params.onKernelError?.(error);
    }
    const { code, message } = readErrorCodeAndStatus(error);
    return { ok: false, kind, code, message: message || null };
  }
}

/**
 * Explicitly creates a human-confirmed personal to-do online when listId, dueTime, or checklist
 * is present. On transient/offline failures, callers keep the draft open with the same
 * idempotencyKey so retrying cannot create a duplicate if the timed-out request already committed.
 */
export async function createConfirmedOnlineTodoOnServer(params: {
  client: Pick<VoiceCaptureClient, 'notes'>;
  title: string;
  description: string;
  dueOn: string | null;
  dueTime: string | null;
  timeZone: string;
  todoPriority: CachedTodoPriority;
  listId: string | null;
  checklist: readonly string[];
  idempotencyKey: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<{ todoId: string }>> {
  try {
    const cleanChecklist = params.checklist
      .map((s) => s.trim().slice(0, VOICE_CHECKLIST_ITEM_MAX))
      .filter((s) => s.length > 0)
      .slice(0, VOICE_CHECKLIST_MAX)
      .map((text) => ({ text, done: false }));
    const created = await params.client.notes.todos.create({
      title: params.title.trim().slice(0, VOICE_TITLE_MAX),
      details: params.description.trim().slice(0, MAX_OFFLINE_CAPTURE_BODY_LEN),
      checklist: cleanChecklist,
      priority: params.todoPriority,
      listId: params.listId || null,
      dueOn: params.dueOn || null,
      dueTime: params.dueOn && params.dueTime ? params.dueTime : null,
      timeZone: params.timeZone,
      reminder: 'auto',
      idempotencyKey: params.idempotencyKey,
    });
    return { ok: true, value: { todoId: created.todoId } };
  } catch (error) {
    const kind = classifyTeamworkError(error);
    if (kind === 'auth' || kind === 'mfa') {
      params.onKernelError?.(error);
    }
    const { code, message } = readErrorCodeAndStatus(error);
    return { ok: false, kind, code, message: message || null };
  }
}
