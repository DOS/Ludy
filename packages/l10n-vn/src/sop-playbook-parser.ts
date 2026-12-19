// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic SOP Markdown step parser (Wave 31B Slice 1, Refs #10092).
// Extracts structured playbook steps from all 9 Wave 26 VN/EN SME SOP starter templates
// as well as generic Markdown checklists (`- [ ]`), numbered lists (`1.`), and `##` sections.
// Zero AI calls, O(n) single-pass parsing with strict output bounds.

export const SOP_PARSER_MAX_INPUT_BYTES = 100_000;
export const SOP_PLAYBOOK_STEPS_MAX = 100;
export const SOP_STEP_TITLE_MAX = 200;
export const SOP_STEP_DESCRIPTION_MAX = 2000;
export const SOP_STEP_CHECKLIST_ITEMS_MAX = 50;
export const SOP_STEP_CHECKLIST_ITEM_MAX = 300;

export interface ParsedSopPlaybookStep {
  title: string;
  description: string | null;
  sectionTitle: string | null;
  defaultAssigneePositionId: null;
  relativeWorkingDays: number;
  checklistItems: string[];
}

export interface ParsedSopPlaybookPreview {
  strategy: 'checklist' | 'numbered' | 'headings' | 'none';
  steps: ParsedSopPlaybookStep[];
  truncated: boolean;
}

const HEADING_RE = /^(#{1,6})[ \t]+(.+)$/;
const CHECKBOX_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.+)$/;
const NUMBERED_RE = /^(\s*)(\d+)[.)]\s+(.+)$/;
const BULLET_RE = /^(\s*)[-*+]\s+(.+)$/;
const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})/;

function stripTrailingAtxHashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && (raw[end - 1] === ' ' || raw[end - 1] === '\t')) end -= 1;
  let hashEnd = end;
  while (hashEnd > 0 && raw[hashEnd - 1] === '#') hashEnd -= 1;
  // Closing ATX hashes only count when preceded by whitespace or at start of heading text
  if (hashEnd < end && (hashEnd === 0 || raw[hashEnd - 1] === ' ' || raw[hashEnd - 1] === '\t')) {
    end = hashEnd;
    while (end > 0 && (raw[end - 1] === ' ' || raw[end - 1] === '\t')) end -= 1;
  }
  return raw.slice(0, end);
}

function leadingIndent(raw: string): number {
  let count = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === ' ') count += 1;
    else if (ch === '\t') count += 2;
    else break;
  }
  return count;
}

// Non-backtracking single-token timing hints found in Vietnamese & English SME SOP templates.
const D_OFFSET_RE = /\(\s*[dDtT]\s*([+-])\s*(\d{1,3})\s*\)|\b[dDtT]([+-])(\d{1,3})\b/;
const DAY_NUMBER_RE = /\(\s*(?:day|ngày)\s*(\d{1,3})\s*\)/i;
const WEEK_NUMBER_RE = /\(\s*(?:week|tuần)\s*(\d{1,2})\s*\)/i;
const WORKING_DAYS_VI_RE = /(\d{1,3})\s*ngày\s*làm\s*việc/i;
const WORKING_DAYS_EN_RE = /(\d{1,3})\s*(?:working|business)\s*days?/i;
const HOURS_WINDOW_RE = /(?:trong|within|sau|after)\s*(?:vòng\s*)?(\d{1,3})\s*(?:giờ|h\b|hours?)/i;

const EXECUTION_HEADING_KEYWORDS = [
  'cac buoc',
  'quy trinh',
  'thuc hien',
  'checklist',
  'execution steps',
  'steps',
  'procedure',
  'workflow',
  'action items',
  'ban giao',
  'handover',
  'onboarding',
  'ke hoach',
];

const METADATA_HEADING_KEYWORDS = [
  'muc tieu',
  'pham vi',
  'objective',
  'purpose',
  'scope',
  'dau moi',
  'phu trach',
  'owners',
  'owner',
  'kiem soat rui ro',
  'risk',
  'ghi chu',
  'notes',
  'tai lieu',
  'reference',
  'boi canh',
  'context',
  'quyet dinh',
  'decision',
  'thong tin chung',
  'overview',
];

function foldAsciiLower(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim();
}

function stripInlineMarkdown(raw: string): string {
  let text = raw.trim();
  // Strip inline markdown links [label](url) -> label (linear non-greedy single pass without nested quantifiers)
  text = text.replace(/\[([^\]]{1,200})\]\([^)]{1,500}\)/g, '$1');
  // Strip bold/italic/code delimiters
  text = text.replace(/[*_`~]+/g, '');
  // Collapse whitespace
  text = text.replace(/\s+/g, ' ').trim();
  return text;
}

function clampString(value: string, maxLen: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return trimmed.slice(0, maxLen).trim();
}

function isExecutionHeading(heading: string | null): boolean {
  if (!heading) return false;
  const folded = foldAsciiLower(heading);
  return EXECUTION_HEADING_KEYWORDS.some((kw) => folded.includes(kw));
}

function isMetadataHeading(heading: string | null): boolean {
  if (!heading) return false;
  const folded = foldAsciiLower(heading);
  return METADATA_HEADING_KEYWORDS.some((kw) => folded.includes(kw));
}

/**
 * Deterministically infers a step's relative working-day offset from explicit timing cues in its text,
 * falling back to sequential working days (`fallbackOffset`).
 */
export function inferRelativeWorkingDays(text: string, fallbackOffset: number): number {
  const dMatch = D_OFFSET_RE.exec(text);
  if (dMatch) {
    const sign = dMatch[1] ?? dMatch[3];
    const num = Number(dMatch[2] ?? dMatch[4]);
    if (Number.isFinite(num) && num <= 365) {
      return sign === '-' ? -num : num;
    }
  }

  const wdVi = WORKING_DAYS_VI_RE.exec(text);
  if (wdVi) {
    const num = Number(wdVi[1]);
    if (Number.isFinite(num) && num >= 0 && num <= 365) return num;
  }

  const wdEn = WORKING_DAYS_EN_RE.exec(text);
  if (wdEn) {
    const num = Number(wdEn[1]);
    if (Number.isFinite(num) && num >= 0 && num <= 365) return num;
  }

  const weekMatch = WEEK_NUMBER_RE.exec(text);
  if (weekMatch) {
    const weeks = Number(weekMatch[1]);
    if (Number.isFinite(weeks) && weeks >= 1 && weeks <= 52) {
      return Math.min(365, weeks * 5);
    }
  }

  const dayMatch = DAY_NUMBER_RE.exec(text);
  if (dayMatch) {
    const dayNum = Number(dayMatch[1]);
    if (Number.isFinite(dayNum) && dayNum >= 1 && dayNum <= 365) {
      // Day 1 -> 0 working days after baseDateOn (due on day 1 itself), Day 30 -> 22 working days (~1 work month).
      if (dayNum === 1) return 0;
      if (dayNum >= 28 && dayNum <= 31) return 22;
      if (dayNum >= 58 && dayNum <= 62) return 44;
      if (dayNum >= 88 && dayNum <= 92) return 66;
      return Math.min(365, dayNum);
    }
  }

  const hoursMatch = HOURS_WINDOW_RE.exec(text);
  if (hoursMatch) {
    const hours = Number(hoursMatch[1]);
    if (Number.isFinite(hours) && hours >= 1 && hours <= 240) {
      return Math.max(1, Math.ceil(hours / 24));
    }
  }

  return fallbackOffset;
}

interface RawLine {
  lineNo: number;
  raw: string;
  section: string | null;
  sectionLevel: number;
}

interface DraftStep {
  title: string;
  section: string | null;
  descriptionParts: string[];
  checklistItems: string[];
  explicitHintSource: string;
}

function finalizeSteps(drafts: DraftStep[]): { steps: ParsedSopPlaybookStep[]; truncated: boolean } {
  const truncated = drafts.length > SOP_PLAYBOOK_STEPS_MAX;
  const bounded = drafts.slice(0, SOP_PLAYBOOK_STEPS_MAX);
  const steps: ParsedSopPlaybookStep[] = [];
  let runningFallback = 0;

  for (const draft of bounded) {
    const title = clampString(stripInlineMarkdown(draft.title), SOP_STEP_TITLE_MAX);
    if (!title) continue;
    runningFallback += 1;

    const sectionPrefix =
      draft.section && !isExecutionHeading(draft.section) && !isMetadataHeading(draft.section)
        ? draft.section
        : null;
    const descPieces: string[] = [];
    if (sectionPrefix && !title.toLowerCase().includes(sectionPrefix.toLowerCase())) {
      descPieces.push(sectionPrefix);
    }
    for (const part of draft.descriptionParts) {
      const cleaned = stripInlineMarkdown(part);
      if (cleaned) descPieces.push(cleaned);
    }
    const combinedDesc = descPieces.join('\n').trim();
    const description = combinedDesc ? clampString(combinedDesc, SOP_STEP_DESCRIPTION_MAX) : null;

    const checklistItems: string[] = [];
    for (const item of draft.checklistItems) {
      if (checklistItems.length >= SOP_STEP_CHECKLIST_ITEMS_MAX) break;
      const cleaned = clampString(stripInlineMarkdown(item), SOP_STEP_CHECKLIST_ITEM_MAX);
      if (cleaned) checklistItems.push(cleaned);
    }

    const relativeWorkingDays = inferRelativeWorkingDays(draft.explicitHintSource, runningFallback);
    steps.push({
      title,
      description,
      sectionTitle: draft.section,
      defaultAssigneePositionId: null,
      relativeWorkingDays,
      checklistItems,
    });
  }

  return { steps, truncated };
}

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  // Fast path: every UTF-16 code unit encodes to at most 3 UTF-8 bytes (4 bytes per 2-unit surrogate pair).
  if (input.length * 3 <= maxBytes) return input;
  let bytes = 0;
  let end = 0;
  while (end < input.length) {
    const cp = input.codePointAt(end)!;
    const step = cp > 0xffff ? 2 : 1;
    const utf8Len = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + utf8Len > maxBytes) break;
    bytes += utf8Len;
    end += step;
  }
  return end === input.length ? input : input.slice(0, end);
}

function collectLines(markdown: string): RawLine[] {
  const bounded = truncateUtf8Bytes(markdown, SOP_PARSER_MAX_INPUT_BYTES);
  const lines = bounded.split(/\r?\n/);
  const out: RawLine[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let currentSection: string | null = null;
  let currentSectionLevel = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (fenceChar !== null) {
      // Closing fence: same char, at least opening length, optional surrounding spaces only
      if (trimmed.length >= fenceLen) {
        let allSame = true;
        for (let k = 0; k < trimmed.length; k += 1) {
          if (trimmed[k] !== fenceChar) {
            allSame = false;
            break;
          }
        }
        if (allSame) {
          fenceChar = null;
          fenceLen = 0;
        }
      }
      continue;
    }

    const fenceOpen = FENCE_OPEN_RE.exec(raw);
    if (fenceOpen) {
      const marker = fenceOpen[1] ?? '';
      fenceChar = marker[0] === '~' ? '~' : '`';
      fenceLen = marker.length;
      continue;
    }

    const h = HEADING_RE.exec(trimmed);
    if (h) {
      const level = (h[1] ?? '').length;
      const headingText = stripInlineMarkdown(stripTrailingAtxHashes(h[2] ?? ''));
      if (level >= 2 && headingText) {
        currentSection = headingText;
        currentSectionLevel = level;
      }
      out.push({ lineNo: i, raw, section: currentSection, sectionLevel: currentSectionLevel });
      continue;
    }
    out.push({ lineNo: i, raw, section: currentSection, sectionLevel: currentSectionLevel });
  }
  return out;
}

function extractChecklistDrafts(lines: readonly RawLine[]): DraftStep[] {
  const drafts: DraftStep[] = [];
  let current: DraftStep | null = null;
  let currentIndent = -1;

  for (const entry of lines) {
    const trimmed = entry.raw.trim();
    if (!trimmed) continue;
    if (HEADING_RE.test(trimmed)) {
      current = null;
      currentIndent = -1;
      continue;
    }

    const cb = CHECKBOX_RE.exec(entry.raw);
    if (cb) {
      const indent = (cb[1] ?? '').replace(/\t/g, '  ').length;
      const text = (cb[3] ?? '').trim();
      if (current && indent > currentIndent) {
        current.checklistItems.push(text);
      } else {
        current = {
          title: text,
          section: entry.section,
          descriptionParts: [],
          checklistItems: [],
          explicitHintSource: text,
        };
        currentIndent = indent;
        drafts.push(current);
      }
      continue;
    }

    if (current) {
      const subBullet = BULLET_RE.exec(entry.raw);
      if (subBullet) {
        const indent = (subBullet[1] ?? '').replace(/\t/g, '  ').length;
        if (indent > currentIndent) {
          current.checklistItems.push((subBullet[2] ?? '').trim());
          continue;
        }
      }
      const subNumbered = NUMBERED_RE.exec(entry.raw);
      if (subNumbered) {
        const indent = (subNumbered[1] ?? '').replace(/\t/g, '  ').length;
        if (indent > currentIndent) {
          current.checklistItems.push((subNumbered[3] ?? '').trim());
          continue;
        }
      }
      if (leadingIndent(entry.raw) > currentIndent) {
        current.descriptionParts.push(trimmed);
        continue;
      }
      current = null;
      currentIndent = -1;
    }
  }
  return drafts;
}

function extractNumberedDrafts(lines: readonly RawLine[]): DraftStep[] {
  const execLines = lines.filter((l) => isExecutionHeading(l.section));
  const candidates = execLines.some((l) => NUMBERED_RE.test(l.raw)) ? execLines : lines;

  const drafts: DraftStep[] = [];
  let current: DraftStep | null = null;
  let currentIndent = -1;

  for (const entry of candidates) {
    const trimmed = entry.raw.trim();
    if (!trimmed) continue;
    if (HEADING_RE.test(trimmed)) {
      current = null;
      currentIndent = -1;
      continue;
    }

    const num = NUMBERED_RE.exec(entry.raw);
    if (num) {
      const indent = (num[1] ?? '').replace(/\t/g, '  ').length;
      const text = (num[3] ?? '').trim();
      if (current && indent > currentIndent) {
        current.checklistItems.push(text);
      } else if (!isMetadataHeading(entry.section) || isExecutionHeading(entry.section)) {
        current = {
          title: text,
          section: entry.section,
          descriptionParts: [],
          checklistItems: [],
          explicitHintSource: text,
        };
        currentIndent = indent;
        drafts.push(current);
      }
      continue;
    }

    if (current) {
      const subCb = CHECKBOX_RE.exec(entry.raw);
      if (subCb) {
        current.checklistItems.push((subCb[3] ?? '').trim());
        continue;
      }
      const subBullet = BULLET_RE.exec(entry.raw);
      if (subBullet) {
        const indent = (subBullet[1] ?? '').replace(/\t/g, '  ').length;
        if (indent > currentIndent) {
          current.checklistItems.push((subBullet[2] ?? '').trim());
          continue;
        }
      }
      if (leadingIndent(entry.raw) > currentIndent) {
        current.descriptionParts.push(trimmed);
        continue;
      }
      current = null;
      currentIndent = -1;
    }
  }
  return drafts;
}

function extractSectionDrafts(lines: readonly RawLine[]): DraftStep[] {
  const sections: DraftStep[] = [];
  let current: DraftStep | null = null;

  for (const entry of lines) {
    const trimmed = entry.raw.trim();
    if (!trimmed) continue;
    const h = HEADING_RE.exec(trimmed);
    if (h) {
      const level = (h[1] ?? '').length;
      const headingText = stripInlineMarkdown(stripTrailingAtxHashes(h[2] ?? ''));
      if (level >= 2 && headingText && !isMetadataHeading(headingText)) {
        current = {
          title: headingText,
          section: null,
          descriptionParts: [],
          checklistItems: [],
          explicitHintSource: headingText,
        };
        sections.push(current);
      } else {
        current = null;
      }
      continue;
    }
    if (!current) continue;
    const cb = CHECKBOX_RE.exec(entry.raw);
    if (cb) {
      current.checklistItems.push((cb[3] ?? '').trim());
      continue;
    }
    const bullet = BULLET_RE.exec(entry.raw);
    if (bullet) {
      current.checklistItems.push((bullet[2] ?? '').trim());
      continue;
    }
    current.descriptionParts.push(trimmed);
  }
  return sections;
}

/**
 * Deterministically parses an SOP Markdown document into executable playbook steps with zero AI calls.
 * Priority:
 *   1. Markdown checklist items (`- [ ]` / `- [x]`), nesting indented sub-bullets as `checklistItems`.
 *   2. Numbered list steps (`1.` / `1)`), preferring execution/procedure headings when present.
 *   3. `##` / `###` sections (skipping metadata-only sections), turning bullets under each section into `checklistItems`.
 */
export function parseSopMarkdownSteps(markdown: string): ParsedSopPlaybookPreview {
  if (!markdown || !markdown.trim()) {
    return { strategy: 'none', steps: [], truncated: false };
  }
  const lines = collectLines(markdown);

  const checklistDrafts = extractChecklistDrafts(lines);
  if (checklistDrafts.length > 0) {
    const { steps, truncated } = finalizeSteps(checklistDrafts);
    if (steps.length > 0) {
      return { strategy: 'checklist', steps, truncated };
    }
  }

  const numberedDrafts = extractNumberedDrafts(lines);
  if (numberedDrafts.length > 0) {
    const { steps, truncated } = finalizeSteps(numberedDrafts);
    if (steps.length > 0) {
      return { strategy: 'numbered', steps, truncated };
    }
  }

  const sectionDrafts = extractSectionDrafts(lines);
  if (sectionDrafts.length > 0) {
    const { steps, truncated } = finalizeSteps(sectionDrafts);
    if (steps.length > 0) {
      return { strategy: 'headings', steps, truncated };
    }
  }

  return { strategy: 'none', steps: [], truncated: false };
}
