// SPDX-License-Identifier: AGPL-3.0-only
// Client-side deterministic preview, idempotency, and embed helpers for 1-click Project Kickoff from Notes (#9091, Refs #9087).
// Mirrors parseNoteToProjectKickoffDeterministic (packages/agent/src/member-vy/kickoff-from-note.ts) in strict O(n) linear time
// so NoteProjectKickoffDialog opens at 0ms even when AI is completely off, paused, or out of budget.
import {
  NOTE_BODY_MAX,
  PROJECT_KICKOFF_DESCRIPTION_DRAFT_MAX,
  PROJECT_KICKOFF_MILESTONES_CONFIRM_MAX,
  PROJECT_KICKOFF_MILESTONES_DRAFT_MAX,
  PROJECT_KICKOFF_TASKS_MAX,
  PROJECT_MILESTONE_NAME_MAX,
  PROJECT_NAME_MAX,
  PROJECT_TASK_TITLE_MAX,
  isRealCalendarDate,
  type ProjectKickoffDraft,
  type ProjectKickoffDraftMilestone,
  type ProjectKickoffDraftTask,
} from '@ludy/kernel-contract';
import { extractNoteEmbedIds, fenceMarkerOfLine, isClosingFenceLine, isNoteUuid } from './notes.ts';

export const NOTE_KICKOFF_LIMITS = {
  maxNameChars: PROJECT_NAME_MAX,
  maxDescriptionDraftChars: PROJECT_KICKOFF_DESCRIPTION_DRAFT_MAX,
  maxMilestoneNameChars: PROJECT_MILESTONE_NAME_MAX,
  maxMilestonesDraft: PROJECT_KICKOFF_MILESTONES_DRAFT_MAX,
  maxMilestonesConfirm: PROJECT_KICKOFF_MILESTONES_CONFIRM_MAX,
  maxTasks: PROJECT_KICKOFF_TASKS_MAX,
  maxTitleChars: PROJECT_TASK_TITLE_MAX,
} as const;

const INVISIBLE_FORMAT_RE = /[\u115F\u1160\u180B-\u180D\u2800\u3164\uFFA0\p{Cf}\p{Co}\p{Cn}\u{E0000}-\u{E007F}]|\u034F/gu;

function stripControlAndInvisible(raw: string): string {
  const withoutInvisible = raw.replace(INVISIBLE_FORMAT_RE, '');
  let out = '';
  for (let i = 0; i < withoutInvisible.length; i++) {
    const code = withoutInvisible.charCodeAt(i);
    // Drop lone UTF-16 surrogates cleanly and normalize C0/DEL control bytes to spaces.
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = withoutInvisible.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += withoutInvisible[i]! + withoutInvisible[i + 1]!;
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += code < 0x20 || code === 0x7f ? ' ' : withoutInvisible[i]!;
  }
  return out;
}

function clipText(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  return raw.slice(0, maxChars).trim();
}

function collapseSpaces(raw: string): string {
  let out = '';
  let inSpace = false;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0b || code === 0x0c) {
      if (!inSpace && out.length > 0) {
        out += ' ';
        inSpace = true;
      }
    } else {
      out += raw[i]!;
      inSpace = false;
    }
  }
  return inSpace ? out.slice(0, -1) : out;
}

function isDigitCode(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isWordBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code >= 0x80
  );
}

/** Strips inline markdown, [[wikilinks]], and {{task:...}} / {{project:...}} tokens in strict O(n) linear time. */
export function stripMarkdownSyntaxLinear(raw: string): string {
  const cleaned = stripControlAndInvisible(raw);
  const len = cleaned.length;
  let out = '';
  let noDoubleCurly = false;
  let noDoubleBracket = false;
  let noSingleBracket = false;
  let cachedFailedCloseBracket = -2;
  let noParen = false;
  let maxUnmatchedTicks = 17;

  let i = 0;
  while (i < len) {
    const ch = cleaned[i]!;

    if (!noDoubleCurly && ch === '{' && cleaned[i + 1] === '{') {
      const prefix = cleaned.slice(i + 2, i + 10).toLowerCase();
      if (prefix.startsWith('task:') || prefix.startsWith('project:')) {
        const close = cleaned.indexOf('}}', i + 2);
        if (close === -1) {
          noDoubleCurly = true;
        } else {
          out += ' ';
          i = close + 2;
          continue;
        }
      }
    }

    if (!noDoubleBracket && ch === '[' && cleaned[i + 1] === '[') {
      const close = cleaned.indexOf(']]', i + 2);
      if (close === -1) {
        noDoubleBracket = true;
      } else {
        const inner = cleaned.slice(i + 2, close);
        const nested = inner.lastIndexOf('[[');
        if (nested !== -1) {
          out += cleaned.slice(i, i + 2 + nested);
          i = i + 2 + nested;
          continue;
        }
        const pipe = inner.indexOf('|');
        const label = pipe !== -1 ? inner.slice(pipe + 1).trim() || inner.slice(0, pipe).trim() : inner.trim();
        out += label;
        i = close + 2;
        continue;
      }
    }

    if (!noSingleBracket && !noParen && (ch === '[' || (ch === '!' && cleaned[i + 1] === '['))) {
      const bracketStart = ch === '!' ? i + 1 : i;
      if (bracketStart >= cachedFailedCloseBracket) {
        const closeBracket = cleaned.indexOf(']', bracketStart + 1);
        if (closeBracket === -1) {
          noSingleBracket = true;
        } else if (cleaned[closeBracket + 1] === '(') {
          const closeParen = cleaned.indexOf(')', closeBracket + 2);
          if (closeParen === -1) {
            noParen = true;
          } else {
            const label = cleaned.slice(bracketStart + 1, closeBracket);
            out += label.trim();
            i = closeParen + 1;
            continue;
          }
        } else {
          cachedFailedCloseBracket = closeBracket;
        }
      }
    }

    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < len && cleaned[i + ticks] === '`') ticks++;
      if (ticks < maxUnmatchedTicks) {
        const delim = '`'.repeat(ticks);
        const close = cleaned.indexOf(delim, i + ticks);
        if (close !== -1) {
          out += cleaned.slice(i + ticks, close);
          i = close + ticks;
          continue;
        }
        maxUnmatchedTicks = ticks;
      }
      i += ticks;
      continue;
    }

    if (ch === '*' || ch === '~') {
      i++;
      continue;
    }
    if (ch === '_') {
      if (cleaned[i + 1] === '_') {
        i += 2;
        continue;
      }
      const prevWord = i > 0 && isWordBoundaryChar(cleaned[i - 1]);
      const nextWord = i + 1 < len && isWordBoundaryChar(cleaned[i + 1]);
      if (!prevWord || !nextWord) {
        i++;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return collapseSpaces(out);
}

function parseAtxHeading(line: string): { level: number; text: string } | null {
  let i = 0;
  let spaces = 0;
  while (i < line.length && spaces < 3 && line[i] === ' ') {
    spaces++;
    i++;
  }
  if (line[i] !== '#') return null;
  let level = 0;
  while (i + level < line.length && level < 7 && line[i + level] === '#') level++;
  if (level < 1 || level > 6) return null;
  const after = line[i + level];
  if (after !== undefined && after !== ' ' && after !== '\t') return null;
  let rawText = line.slice(i + level).trim();
  if (rawText.endsWith('#')) {
    let end = rawText.length;
    while (end > 0 && rawText[end - 1] === '#') end--;
    if (end === 0) {
      rawText = '';
    } else if (rawText[end - 1] === ' ' || rawText[end - 1] === '\t') {
      rawText = rawText.slice(0, end).trimEnd();
    }
  }
  return { level, text: rawText };
}

function parseListLine(line: string): { checked: boolean; text: string } | null {
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
  if (i >= line.length) return null;

  let afterMarker = -1;
  const ch = line[i]!;
  if ((ch === '-' || ch === '*' || ch === '+') && (line[i + 1] === ' ' || line[i + 1] === '\t')) {
    afterMarker = i + 2;
  } else if (isDigitCode(line.charCodeAt(i))) {
    let digits = 0;
    while (i + digits < line.length && digits < 5 && isDigitCode(line.charCodeAt(i + digits))) digits++;
    if (
      digits >= 1 &&
      digits <= 4 &&
      (line[i + digits] === '.' || line[i + digits] === ')') &&
      (line[i + digits + 1] === ' ' || line[i + digits + 1] === '\t')
    ) {
      afterMarker = i + digits + 2;
    }
  }
  if (afterMarker === -1) return null;

  while (afterMarker < line.length && (line[afterMarker] === ' ' || line[afterMarker] === '\t')) afterMarker++;
  if (line[afterMarker] === '[' && line[afterMarker + 2] === ']') {
    const inner = line[afterMarker + 1];
    const next = line[afterMarker + 3];
    if ((inner === ' ' || inner === 'x' || inner === 'X') && (next === undefined || next === ' ' || next === '\t')) {
      return {
        checked: inner === 'x' || inner === 'X',
        text: line.slice(afterMarker + 3).trimStart(),
      };
    }
  }
  return { checked: false, text: line.slice(afterMarker) };
}

function isHorizontalRule(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 3) return false;
  const ch = trimmed[0];
  if (ch !== '-' && ch !== '*' && ch !== '_') return false;
  let count = 0;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === ch) count++;
    else if (trimmed[i] !== ' ' && trimmed[i] !== '\t') return false;
  }
  return count >= 3;
}

function extractHeadingDateAndName(rawHeading: string): { name: string; targetOn: string | null } {
  let targetOn: string | null = null;
  let dateStart = -1;

  for (let i = 0; i + 10 <= rawHeading.length; i++) {
    if (
      isDigitCode(rawHeading.charCodeAt(i)) &&
      isDigitCode(rawHeading.charCodeAt(i + 1)) &&
      isDigitCode(rawHeading.charCodeAt(i + 2)) &&
      isDigitCode(rawHeading.charCodeAt(i + 3)) &&
      rawHeading[i + 4] === '-' &&
      isDigitCode(rawHeading.charCodeAt(i + 5)) &&
      isDigitCode(rawHeading.charCodeAt(i + 6)) &&
      rawHeading[i + 7] === '-' &&
      isDigitCode(rawHeading.charCodeAt(i + 8)) &&
      isDigitCode(rawHeading.charCodeAt(i + 9))
    ) {
      const prevDigit = i > 0 && isDigitCode(rawHeading.charCodeAt(i - 1));
      const nextDigit = i + 10 < rawHeading.length && isDigitCode(rawHeading.charCodeAt(i + 10));
      if (!prevDigit && !nextDigit) {
        const candidate = rawHeading.slice(i, i + 10);
        if (isRealCalendarDate(candidate)) {
          targetOn = candidate;
          dateStart = i;
          break;
        }
      }
    }
  }

  let candidateName = rawHeading;
  if (targetOn !== null && dateStart !== -1) {
    let removeStart = dateStart;
    let removeEnd = dateStart + 10;
    const beforeChar = rawHeading[removeStart - 1];
    const afterChar = rawHeading[removeEnd];
    if ((beforeChar === '(' && afterChar === ')') || (beforeChar === '[' && afterChar === ']')) {
      removeStart -= 1;
      removeEnd += 1;
    }
    while (removeStart > 0 && (rawHeading[removeStart - 1] === ' ' || rawHeading[removeStart - 1] === '\t')) {
      removeStart--;
    }
    if (
      removeStart > 0 &&
      (rawHeading[removeStart - 1] === ':' ||
        ((rawHeading[removeStart - 1] === '-' || rawHeading[removeStart - 1] === '|') &&
          (rawHeading[removeStart - 2] === ' ' || rawHeading[removeStart - 2] === '\t')))
    ) {
      removeStart -= 1;
      while (removeStart > 0 && (rawHeading[removeStart - 1] === ' ' || rawHeading[removeStart - 1] === '\t')) removeStart--;
    }
    if (removeStart === 0) {
      while (removeEnd < rawHeading.length && (rawHeading[removeEnd] === ' ' || rawHeading[removeEnd] === '\t')) removeEnd++;
      if (rawHeading[removeEnd] === '-' || rawHeading[removeEnd] === ':' || rawHeading[removeEnd] === '|') {
        removeEnd += 1;
      }
    }
    const withoutDate = collapseSpaces(`${rawHeading.slice(0, removeStart)} ${rawHeading.slice(removeEnd)}`);
    if (stripMarkdownSyntaxLinear(withoutDate).length > 0) {
      candidateName = withoutDate;
    }
  }

  const cleanName = clipText(stripMarkdownSyntaxLinear(candidateName), NOTE_KICKOFF_LIMITS.maxMilestoneNameChars);
  return { name: cleanName, targetOn };
}

function defaultProjectName(language: 'vi' | 'en'): string {
  return language === 'en' ? 'Untitled project' : 'Dự án mới';
}

/**
 * Pure O(n) deterministic note-to-project outline parser mirroring the server fallback
 * so the kickoff dialog renders an instant editable preview at 0ms even with AI turned off.
 */
export function buildClientNoteKickoffPreview(
  title: string,
  body: string,
  options?: { language?: 'vi' | 'en' | undefined },
): ProjectKickoffDraft {
  const language = options?.language ?? 'vi';
  const cleanTitle = clipText(stripMarkdownSyntaxLinear(title), NOTE_KICKOFF_LIMITS.maxNameChars);
  const name = cleanTitle.length > 0 ? cleanTitle : defaultProjectName(language);

  const normalizedBody = body.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const lines = normalizedBody.split('\n');

  const introLines: string[] = [];
  const milestones: ProjectKickoffDraftMilestone[] = [];
  const milestoneTempIdByKey = new Map<string, string>();
  const tasks: ProjectKickoffDraftTask[] = [];
  const seenTaskKeys = new Set<string>();

  let activeFence: { char: '`' | '~'; len: number } | null = null;
  let seenHeadingOrList = false;
  let currentMilestoneTempId: string | null = null;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    if (activeFence !== null) {
      if (isClosingFenceLine(line, activeFence)) activeFence = null;
      continue;
    }
    const openedFence = fenceMarkerOfLine(line);
    if (openedFence !== null) {
      activeFence = openedFence;
      continue;
    }

    const heading = parseAtxHeading(line);
    if (heading !== null) {
      seenHeadingOrList = true;
      if (heading.level === 1) {
        currentMilestoneTempId = null;
      } else if (heading.level === 2 || heading.level === 3) {
        const extracted = extractHeadingDateAndName(heading.text);
        if (extracted.name.length > 0) {
          const key = extracted.name.trim().normalize('NFC').toLowerCase();
          const existingTempId = milestoneTempIdByKey.get(key);
          if (existingTempId !== undefined) {
            currentMilestoneTempId = existingTempId;
          } else if (milestones.length < NOTE_KICKOFF_LIMITS.maxMilestonesDraft) {
            const tempId = `m-${milestones.length + 1}`;
            milestones.push({ tempId, name: extracted.name, targetOn: extracted.targetOn });
            milestoneTempIdByKey.set(key, tempId);
            currentMilestoneTempId = tempId;
          } else {
            currentMilestoneTempId = null;
          }
        }
      }
      continue;
    }

    const listItem = parseListLine(line);
    if (listItem !== null) {
      seenHeadingOrList = true;
      if (listItem.checked) continue;
      const cleanTask = clipText(stripMarkdownSyntaxLinear(listItem.text), NOTE_KICKOFF_LIMITS.maxTitleChars);
      if (cleanTask.length === 0) continue;
      const taskKey = cleanTask.toLowerCase();
      if (seenTaskKeys.has(taskKey)) continue;
      if (tasks.length < NOTE_KICKOFF_LIMITS.maxTasks) {
        seenTaskKeys.add(taskKey);
        tasks.push({
          title: cleanTask,
          milestoneTempId: currentMilestoneTempId,
          priority: null,
          dueOn: null,
        });
      }
      continue;
    }

    if (!seenHeadingOrList) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || isHorizontalRule(trimmed)) continue;
      const withoutQuote = trimmed.startsWith('>') ? trimmed.slice(1).trimStart() : trimmed;
      const cleanedIntro = stripMarkdownSyntaxLinear(withoutQuote);
      if (cleanedIntro.length > 0) {
        introLines.push(cleanedIntro);
      }
    }
  }

  const joinedIntro = collapseSpaces(introLines.join(' '));
  const description =
    joinedIntro.length > 0 ? clipText(joinedIntro, NOTE_KICKOFF_LIMITS.maxDescriptionDraftChars) || null : null;

  return {
    name,
    description,
    targetOn: null,
    milestones,
    tasks,
  };
}

export interface KickoffIdempotencyState {
  signature: string;
  key: string;
}

export function createKickoffIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const hex = '0123456789abcdef';
  const bytes = Array.from({ length: 32 }, () => hex[Math.floor(Math.random() * 16)]!);
  bytes[12] = '4';
  bytes[16] = hex[(Number.parseInt(bytes[16]!, 16) & 0x3) | 0x8]!;
  return `${bytes.slice(0, 8).join('')}-${bytes.slice(8, 12).join('')}-${bytes.slice(12, 16).join('')}-${bytes.slice(16, 20).join('')}-${bytes.slice(20).join('')}`;
}

/** Keeps the same UUID across double-clicks/retries of identical kickoff payloads, rotating whenever the payload changes. */
export function resolveKickoffIdempotencyKey(
  current: KickoffIdempotencyState | null,
  signature: string,
  createKey: () => string = createKickoffIdempotencyKey,
): KickoffIdempotencyState {
  if (current && current.signature === signature) return current;
  return { signature, key: createKey() };
}

/** Returns the set of milestone tempIds whose trimmed NFC lowercase name collides with another milestone. */
export function findDuplicateMilestoneIds(
  milestones: ReadonlyArray<{ tempId: string; name: string }>,
): Set<string> {
  const firstByKey = new Map<string, string>();
  const duplicates = new Set<string>();
  for (const ms of milestones) {
    const key = ms.name.trim().normalize('NFC').toLowerCase();
    if (!key) continue;
    const firstId = firstByKey.get(key);
    if (firstId !== undefined) {
      duplicates.add(firstId);
      duplicates.add(ms.tempId);
    } else {
      firstByKey.set(key, ms.tempId);
    }
  }
  return duplicates;
}

export function hasProjectEmbedTokenInBody(body: string, projectId: string): boolean {
  const normalizedId = projectId.trim().toLowerCase();
  if (!normalizedId) return false;
  if (isNoteUuid(normalizedId)) {
    return extractNoteEmbedIds(body).projectIds.includes(normalizedId);
  }
  const expectedLine = `{{project:${normalizedId}}}`;
  const lines = body.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
  let activeFence: { char: '`' | '~'; len: number } | null = null;
  for (const line of lines) {
    if (activeFence !== null) {
      if (isClosingFenceLine(line, activeFence)) activeFence = null;
      continue;
    }
    const opened = fenceMarkerOfLine(line);
    if (opened !== null) {
      activeFence = opened;
      continue;
    }
    if (line.trim().toLowerCase() === expectedLine) return true;
  }
  return false;
}

/**
 * Prepends `{{project:<projectId>}}\n\n` at the top of a note body cleanly,
 * skipping when the live embed already exists or when adding it would exceed NOTE_BODY_MAX.
 */
export function prependProjectEmbedToNoteBody(body: string, projectId: string): string {
  const normalizedId = projectId.trim().toLowerCase();
  if (!normalizedId) return body;
  if (hasProjectEmbedTokenInBody(body, normalizedId)) return body;

  const token = `{{project:${normalizedId}}}`;
  const trimmedLeading = body.replace(/^(?:\r?\n)+/, '');
  const candidate = trimmedLeading.length > 0 ? `${token}\n\n${trimmedLeading}` : `${token}\n\n`;
  if (candidate.length > NOTE_BODY_MAX) return body;
  return candidate;
}
