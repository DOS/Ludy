// SPDX-License-Identifier: AGPL-3.0-only
// Pure O(n) client-side deterministic selection transforms for Notes (Wave 16A Slice 2, #7873):
// zero AI calls, zero network dependencies, used when AI is off, over budget, or unavailable.
import {
  NOTE_BODY_MAX,
  NOTE_SELECTION_MAX_CHARS,
  type NoteAiLanguage,
  type NoteSelectionTransformMode,
} from '@ludy/kernel-contract';

export interface DeterministicSelectionResult {
  outputText: string;
  actionItems: string[];
}

export interface SelectionRange {
  start: number;
  end: number;
}

const MAX_ACTION_ITEMS = 12;
const MAX_ACTION_ITEM_CHARS = 200;

const ACTION_PREFIX_RE =
  /^(?:todo|action|next step|follow\s*up|send|call|check|review|prepare|update|finish|schedule|confirm|contact|can|phai|nho|gui|goi|kiem\s+tra|hoan\s+thanh|chuan\s+bi|cap\s+nhat|lien\s+he|xac\s+nhan|dat\s+lich|lam)(?:[\s:]|$)/;

function foldActionPrefix(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

const CHECKBOX_LINE_RE = /^\s*[-*+]\s*\[\s*\]\s+(.+)$/;
const BULLET_LINE_RE = /^\s*(?:[-*+•]|\d+[.)])\s+(.+)$/;
const HEADING_LINE_RE = /^\s*(#{1,6})\s*(.+)$/;

function stripListPrefix(line: string): string {
  return line
    .replace(/^\s*(?:[-*+•]\s*(?:\[[ xX]\]\s*)?|\d+[.)]\s*)/, '')
    .trim();
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars).trimEnd();
}

function splitSentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '.' || ch === '!' || ch === '?' || ch === '\n') {
      const next = text[i + 1];
      if (ch === '\n' || next === undefined || /\s/.test(next)) {
        const seg = text.slice(start, i + 1).trim();
        if (seg.length > 0) out.push(seg);
        start = i + 1;
      }
    }
  }
  const tail = text.slice(start).trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

/** Deterministic O(n) selection transform across all 4 modes with zero AI calls. */
export function transformSelectionDeterministic(
  selection: string,
  mode: NoteSelectionTransformMode,
  language: NoteAiLanguage = 'vi',
): DeterministicSelectionResult {
  const normalized = selection.replace(/\r\n?/g, '\n').trim();
  if (normalized.length === 0) {
    return { outputText: '', actionItems: [] };
  }

  if (mode === 'polish') {
    const lines = normalized.split('\n');
    const out: string[] = [];
    let blankRun = 0;
    for (const raw of lines) {
      const trimmed = raw.trim().replace(/[ \t]+/g, ' ');
      if (trimmed === '') {
        blankRun += 1;
        if (blankRun <= 1 && out.length > 0) out.push('');
        continue;
      }
      blankRun = 0;
      const heading = HEADING_LINE_RE.exec(trimmed);
      if (heading) {
        out.push(`${heading[1]} ${heading[2]!.trim()}`);
        continue;
      }
      const checked = /^\s*[-*+]\s*\[([ xX])\]\s*(.*)$/.exec(trimmed);
      if (checked) {
        const mark = checked[1]!.toLowerCase() === 'x' ? 'x' : ' ';
        out.push(`- [${mark}] ${checked[2]!.trim()}`);
        continue;
      }
      const bullet = /^\s*[*+•]\s+(.+)$/.exec(trimmed);
      if (bullet) {
        out.push(`- ${bullet[1]!.trim()}`);
        continue;
      }
      out.push(trimmed);
    }
    while (out.length > 0 && out[out.length - 1] === '') out.pop();
    return { outputText: clipText(out.join('\n'), NOTE_SELECTION_MAX_CHARS), actionItems: [] };
  }

  if (mode === 'shorten') {
    const lines = normalized.split('\n');
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of lines) {
      let line = raw.trim().replace(/[ \t]+/g, ' ');
      if (line === '') continue;
      line = line
        .replace(/^\s*[*+•]\s+/, '- ')
        .replace(/\b(?:nói chung là|thực ra thì|cơ bản là|basically|actually|in order to)\b/gi, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
      if (line === '' || line === '-') continue;
      const key = line.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(line);
    }
    const compacted = out.length > 0 ? out.join('\n') : normalized.replace(/\s+/g, ' ');
    return { outputText: clipText(compacted, NOTE_SELECTION_MAX_CHARS), actionItems: [] };
  }

  if (mode === 'summarize') {
    const lines = normalized.split('\n').map((l) => l.trim()).filter(Boolean);
    const keyLines: string[] = [];
    const seen = new Set<string>();
    for (const line of lines) {
      const heading = HEADING_LINE_RE.exec(line);
      const bullet = BULLET_LINE_RE.exec(line);
      const candidate = heading ? heading[2]!.trim() : bullet ? bullet[1]!.trim() : null;
      if (candidate) {
        const key = candidate.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          keyLines.push(`- ${candidate}`);
        }
        if (keyLines.length >= 5) break;
      }
    }
    const sentences = splitSentences(normalized.replace(/^#{1,6}\s*/gm, ''));
    const lead = sentences[0] ?? lines[0] ?? normalized;
    const prefix = language === 'en' ? 'Summary: ' : 'Tóm tắt: ';
    const outputText =
      keyLines.length > 0 && keyLines.length < lines.length
        ? `${prefix}${lead}\n${keyLines.join('\n')}`
        : `${prefix}${sentences.slice(0, 2).join(' ')}`;
    return { outputText: clipText(outputText.trim(), NOTE_SELECTION_MAX_CHARS), actionItems: [] };
  }

  // mode === 'action_items'
  const lines = normalized.split('\n');
  const items: string[] = [];
  const seen = new Set<string>();
  const pushItem = (rawText: string) => {
    const cleaned = stripListPrefix(rawText).replace(/\s+/g, ' ').trim();
    if (cleaned.length === 0) return;
    const bounded = clipText(cleaned, MAX_ACTION_ITEM_CHARS);
    const key = bounded.toLowerCase();
    if (seen.has(key) || items.length >= MAX_ACTION_ITEMS) return;
    seen.add(key);
    items.push(bounded);
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    const checkbox = CHECKBOX_LINE_RE.exec(trimmed);
    if (checkbox) {
      pushItem(checkbox[1]!);
      continue;
    }
    const stripped = stripListPrefix(trimmed);
    if (ACTION_PREFIX_RE.test(foldActionPrefix(stripped))) {
      pushItem(stripped);
    }
  }

  if (items.length === 0) {
    for (const raw of lines) {
      const bullet = BULLET_LINE_RE.exec(raw.trim());
      if (bullet) pushItem(bullet[1]!);
    }
  }
  if (items.length === 0) {
    for (const sentence of splitSentences(normalized)) {
      pushItem(sentence);
      if (items.length >= 5) break;
    }
  }

  const outputText = clipText(
    items.map((item) => `- [ ] ${item}`).join('\n'),
    NOTE_SELECTION_MAX_CHARS,
  );
  return { outputText, actionItems: items };
}

/** Replaces the exact selection range in body, returning null if it would exceed NOTE_BODY_MAX. */
export function replaceSelectionRange(
  body: string,
  range: SelectionRange,
  replacement: string,
): { value: string; start: number; end: number } | null {
  const start = Math.max(0, Math.min(range.start, body.length));
  const end = Math.max(start, Math.min(range.end, body.length));
  const value = `${body.slice(0, start)}${replacement}${body.slice(end)}`;
  if (value.length > NOTE_BODY_MAX) return null;
  return { value, start, end: start + replacement.length };
}

/** Inserts text directly below the selection range, returning null if it would exceed NOTE_BODY_MAX. */
export function insertAfterSelectionRange(
  body: string,
  range: SelectionRange,
  insertion: string,
): { value: string; start: number; end: number } | null {
  const end = Math.max(0, Math.min(range.end, body.length));
  const before = body.slice(0, end);
  const after = body.slice(end);
  const leading = before.endsWith('\n') ? '\n' : '\n\n';
  const inserted = `${leading}${insertion}`;
  const value = `${before}${inserted}${after}`;
  if (value.length > NOTE_BODY_MAX) return null;
  const start = before.length + leading.length;
  return { value, start, end: start + insertion.length };
}
