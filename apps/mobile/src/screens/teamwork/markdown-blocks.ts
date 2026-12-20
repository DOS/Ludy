// SPDX-License-Identifier: AGPL-3.0-only
// Pure Markdown-to-block parser for the mobile Org SOP & Pinned Notes reader (issue #10696).
// Produces plain data blocks rendered exclusively with native React Native Text/View elements.

export const MAX_MARKDOWN_PARSE_CHARS = 16_000;
export const MAX_MARKDOWN_BLOCKS = 400;

export type MarkdownBlock =
  | { type: 'heading1'; text: string }
  | { type: 'heading2'; text: string }
  | { type: 'heading3'; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'bullet'; text: string; depth: number }
  | { type: 'numbered'; index: string; text: string }
  | { type: 'checklist'; checked: boolean; text: string }
  | { type: 'quote'; text: string }
  | { type: 'code'; language: string | null; text: string }
  | { type: 'divider' };

const HEADING_RE = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;
const DIVIDER_RE = /^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/;
const CHECKLIST_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const BULLET_RE = /^(\s*)[-*+]\s+(.*)$/;
const NUMBERED_RE = /^\s*(\d{1,4})[.)]\s+(.*)$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})([^\s`~]*)\s*$/;

function stripUnsafeControlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0x7f)) {
      out += raw[i];
    }
  }
  return out;
}

export function normalizeInlineMarkdown(raw: string): string {
  const clean = stripUnsafeControlChars(raw);
  return clean
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => alt.trim())
    .replace(/\[([^\]]+)\]\([^)]*\)/g, (_m, label: string) => label)
    .replace(/`([^`\n]+)`/g, (_m, code: string) => code)
    .replace(/\*\*([^*\n]+)\*\*/g, (_m, inner: string) => inner)
    .replace(/__([^_\n]+)__/g, (_m, inner: string) => inner)
    .replace(/~~([^~\n]+)~~/g, (_m, inner: string) => inner)
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, (_m, lead: string, inner: string) => `${lead}${inner}`)
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1')
    .trim();
}

function isSpecialLineStart(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  return (
    FENCE_RE.test(line) ||
    HEADING_RE.test(trimmed) ||
    DIVIDER_RE.test(trimmed) ||
    CHECKLIST_RE.test(line) ||
    BULLET_RE.test(line) ||
    NUMBERED_RE.test(line) ||
    QUOTE_RE.test(line)
  );
}

function computeBulletDepth(indent: string): number {
  let spaces = 0;
  for (let i = 0; i < indent.length; i += 1) {
    spaces += indent[i] === '\t' ? 2 : 1;
  }
  return Math.min(2, Math.floor(spaces / 2));
}

function truncateAtCodeUnitBoundary(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  const last = raw.charCodeAt(maxChars - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    return raw.slice(0, maxChars - 1);
  }
  return raw.slice(0, maxChars);
}

interface ParsedMarkdownResult {
  blocks: MarkdownBlock[];
  truncated: boolean;
}

export function parseMarkdownBlocksWithStatus(rawBody: string): ParsedMarkdownResult {
  if (!rawBody) return { blocks: [], truncated: false };
  const normalized = stripUnsafeControlChars(rawBody).replace(/\r\n?/g, '\n');
  const charTruncated = normalized.length > MAX_MARKDOWN_PARSE_CHARS;
  const bounded = truncateAtCodeUnitBoundary(normalized, MAX_MARKDOWN_PARSE_CHARS);
  const lines = bounded.split('\n');
  const blocks: MarkdownBlock[] = [];

  let i = 0;
  while (i < lines.length && blocks.length < MAX_MARKDOWN_BLOCKS) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const markerChar = fenceMatch[1]?.[0] ?? '`';
      const markerLen = fenceMatch[1]?.length ?? 3;
      const language = fenceMatch[2]?.trim() ? fenceMatch[2].trim().slice(0, 32) : null;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const candidate = lines[i] ?? '';
        const closeMatch = FENCE_RE.exec(candidate);
        if (
          closeMatch &&
          closeMatch[1]?.[0] === markerChar &&
          (closeMatch[1]?.length ?? 0) >= markerLen &&
          !closeMatch[2]?.trim()
        ) {
          i += 1;
          break;
        }
        codeLines.push(candidate);
        i += 1;
      }
      blocks.push({
        type: 'code',
        language,
        text: codeLines.join('\n').trimEnd(),
      });
      continue;
    }

    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]?.length ?? 1;
      const text = normalizeInlineMarkdown(headingMatch[2] ?? '');
      if (text) {
        blocks.push({
          type: level === 1 ? 'heading1' : level === 2 ? 'heading2' : 'heading3',
          text,
        });
      }
      i += 1;
      continue;
    }

    if (DIVIDER_RE.test(trimmed)) {
      blocks.push({ type: 'divider' });
      i += 1;
      continue;
    }

    const checklistMatch = CHECKLIST_RE.exec(line);
    if (checklistMatch) {
      const checked = (checklistMatch[2] ?? '').toLowerCase() === 'x';
      const text = normalizeInlineMarkdown(checklistMatch[3] ?? '');
      if (text) {
        blocks.push({ type: 'checklist', checked, text });
      }
      i += 1;
      continue;
    }

    const bulletMatch = BULLET_RE.exec(line);
    if (bulletMatch) {
      const depth = computeBulletDepth(bulletMatch[1] ?? '');
      const text = normalizeInlineMarkdown(bulletMatch[2] ?? '');
      if (text) {
        blocks.push({ type: 'bullet', text, depth });
      }
      i += 1;
      continue;
    }

    const numberedMatch = NUMBERED_RE.exec(line);
    if (numberedMatch) {
      const index = numberedMatch[1] ?? '1';
      const text = normalizeInlineMarkdown(numberedMatch[2] ?? '');
      if (text) {
        blocks.push({ type: 'numbered', index, text });
      }
      i += 1;
      continue;
    }

    const quoteMatch = QUOTE_RE.exec(line);
    if (quoteMatch) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const qm = QUOTE_RE.exec(lines[i] ?? '');
        if (!qm) break;
        const normalized = normalizeInlineMarkdown(qm[1] ?? '');
        if (normalized) quoteLines.push(normalized);
        i += 1;
      }
      if (quoteLines.length > 0) {
        blocks.push({ type: 'quote', text: quoteLines.join('\n') });
      }
      continue;
    }

    const paragraphLines: string[] = [];
    const startIdx = i;
    while (i < lines.length) {
      const current = lines[i] ?? '';
      if (i > startIdx && isSpecialLineStart(current)) break;
      const normalized = normalizeInlineMarkdown(current);
      if (normalized) paragraphLines.push(normalized);
      i += 1;
    }
    if (paragraphLines.length > 0) {
      blocks.push({ type: 'paragraph', text: paragraphLines.join(' ') });
    }
  }

  let blockTruncated = false;
  for (let k = i; k < lines.length; k += 1) {
    if ((lines[k] ?? '').trim().length > 0) {
      blockTruncated = true;
      break;
    }
  }

  return {
    blocks,
    truncated: charTruncated || blockTruncated,
  };
}

export function parseMarkdownBlocks(rawBody: string): MarkdownBlock[] {
  return parseMarkdownBlocksWithStatus(rawBody).blocks;
}
