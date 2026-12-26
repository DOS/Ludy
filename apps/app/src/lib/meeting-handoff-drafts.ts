// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic engine, ADR-0047 evidence resolver, linear-time VI/EN eSign template matcher,
// and self-contained VI/EN copy dictionary for 1-click cited Meeting-to-Quote, eSign, and Project Task
// prefilled handoff drafts (Initiative 4M-1, #13103).
// 100% AI-off compatible (zero LLM calls), zero JS float money math, strict redacted-line exclusion,
// explicit writable-role RBAC allowlist, and zero em dashes.
import {
  QUOTE_TEXT_MAX,
  SIGN_STARTER_TEMPLATE_KINDS,
  TASK_CHECKLIST_STEP_MAX,
  TASK_CHECKLIST_STEPS_MAX,
  type ActionItemView,
  type Highlight,
  type MeetingLink,
  type MeetingResults,
  type SignStarterTemplateKind,
  type TranscriptSegment,
} from '@ludy/kernel-contract';
import type { SignCrmAutofillContact } from './sign-crm-autofill.ts';

export type MeetingHandoffLocale = 'vi' | 'en';

export const HANDOFF_DRAFT_KINDS = ['quote', 'esign', 'project_task'] as const;
export type HandoffDraftKind = (typeof HANDOFF_DRAFT_KINDS)[number];

export interface MeetingHandoffModules {
  crm: boolean;
  sign: boolean;
  projects: boolean;
}

export interface HandoffDecisionEvidence {
  readonly id: string;
  readonly index: number;
  readonly text: string;
}

export interface HandoffActionItemEvidence {
  readonly id: string;
  readonly itemId: string;
  readonly title: string;
  readonly who: string;
  readonly whenDate: string | null;
  readonly transcriptSeconds: number | null;
  readonly stage: 'draft' | 'published';
}

export interface HandoffHighlightEvidence {
  readonly id: string;
  readonly highlightId: string;
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly timestampLabel: string;
  readonly speakerLabel: string;
  readonly text: string;
  readonly stage: 'draft' | 'published';
}

export interface HandoffEvidenceBundle {
  readonly decisions: readonly HandoffDecisionEvidence[];
  readonly actionItems: readonly HandoffActionItemEvidence[];
  readonly highlights: readonly HandoffHighlightEvidence[];
}

export interface LinkedHandoffTargets {
  readonly deal: MeetingLink | null;
  readonly project: MeetingLink | null;
  readonly parties: readonly MeetingLink[];
}

export interface SignTemplateSuggestion {
  readonly kind: SignStarterTemplateKind;
  readonly matched: boolean;
  readonly matchedKeywords: readonly string[];
}

export interface ProjectTaskChecklistDraftItem {
  readonly text: string;
  readonly done: false;
}

export const HANDOFF_WRITABLE_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'member']);
export const HANDOFF_TASK_TITLE_MAX = 300;
export const HANDOFF_TASK_DESCRIPTION_MAX = 10_000;
export const HANDOFF_ESIGN_BRIEF_MAX = 3000;
export const HANDOFF_MAX_DECISIONS = 20;
export const HANDOFF_MAX_ACTION_ITEMS = 25;
export const HANDOFF_MAX_HIGHLIGHTS = 25;
export const HANDOFF_HIGHLIGHT_EXCERPT_MAX = 400;
export const HANDOFF_MAX_SECONDS = 86_400;

const VIETNAMESE_LOCALE_RE = /^vi(?:[-_][a-z0-9]{1,8})*$/i;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FORMAT_CHARS_RE = /\p{Cf}/gu;
const COMBINING_MARKS_RE = /\p{M}+/gu;
const VARIATION_SELECTORS_RE = /[\uFE00-\uFE0F]/gu;
const WHITESPACE_RUN_RE = /\s+/gu;
const GENERIC_SPEAKER_RE = /^(?:speaker|nguoi noi)\s*\d*$/i;

// Look-alike open/close brackets normalized when checking redaction placeholders.
const OPEN_BRACKET_LOOKALIKES = new Set([
  '\uff3b', '\u3010', '\u3014', '\u3016', '\u3018', '\u301a', '\u2045', '\u27e6', '\u27ec',
  '\u2772', '\u2e22', '\u2e24', '\u298b', '\u298d', '\u298f', '\ufe47', '\ufe5d', '\uff62', '\u300c',
]);
const CLOSE_BRACKET_LOOKALIKES = new Set([
  '\uff3d', '\u3011', '\u3015', '\u3017', '\u3019', '\u301b', '\u2046', '\u27e7', '\u27ed',
  '\u2773', '\u2e23', '\u2e25', '\u298c', '\u298e', '\u2990', '\ufe48', '\ufe5e', '\uff63', '\u300d',
]);

export function resolveHandoffLocale(locale: string | null | undefined): MeetingHandoffLocale {
  if (typeof locale === 'string' && VIETNAMESE_LOCALE_RE.test(locale.trim())) {
    return 'vi';
  }
  return 'en';
}

export function isHandoffWritableRole(role: string | null | undefined): boolean {
  return typeof role === 'string' && HANDOFF_WRITABLE_ROLES.has(role.trim());
}

export function visibleHandoffKinds(modules: MeetingHandoffModules): HandoffDraftKind[] {
  const out: HandoffDraftKind[] = [];
  if (modules.crm) out.push('quote');
  if (modules.sign) out.push('esign');
  if (modules.projects) out.push('project_task');
  return out;
}

function isWhitespaceControl(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x85 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isStrippedBmpChar(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x034f ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xffa0
  );
}

function stripUnsafeChars(text: string, preserveNewlines: boolean): string {
  if (text.length === 0) return '';
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (code === 0xdb40 && next >= 0xdc00 && next <= 0xdc7f) {
          out += text.slice(chunkStart, i);
          chunkStart = i + 2;
        }
        i += 1;
        continue;
      }
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (preserveNewlines && code === 0x0a) {
      continue;
    }
    if (isWhitespaceControl(code)) {
      out += `${text.slice(chunkStart, i)} `;
      chunkStart = i + 1;
      continue;
    }
    if (isStrippedBmpChar(code)) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return text;
  return out + text.slice(chunkStart);
}

/** Slices text to at most `maxChars` UTF-16 code units without ever splitting a UTF-16 surrogate pair. */
export function clampCodePointText(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  const limit = Math.floor(maxChars);
  if (text.length <= limit) return text;
  let out = '';
  for (const cp of text) {
    if (out.length + cp.length > limit) break;
    out += cp;
  }
  return out.trimEnd();
}

export function sanitizeHandoffLine(raw: unknown, maxChars?: number): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const cleaned = stripUnsafeChars(raw, false)
    .replace(FORMAT_CHARS_RE, '')
    .normalize('NFC')
    .replace(WHITESPACE_RUN_RE, ' ')
    .trim();
  if (cleaned.replace(VARIATION_SELECTORS_RE, '').trim() === '') return '';
  return maxChars !== undefined ? clampCodePointText(cleaned, maxChars) : cleaned;
}

export function sanitizeHandoffMultiline(raw: unknown, maxChars?: number): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const rawLines = raw.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let pendingBlank = false;
  for (const line of rawLines) {
    const cleaned = stripUnsafeChars(line, false)
      .replace(FORMAT_CHARS_RE, '')
      .normalize('NFC')
      .replace(/[^\S\n]+/gu, ' ')
      .trim();
    if (cleaned.replace(VARIATION_SELECTORS_RE, '').trim() === '') {
      if (out.length > 0) pendingBlank = true;
      continue;
    }
    if (pendingBlank) {
      out.push('');
      pendingBlank = false;
    }
    out.push(cleaned);
  }
  const joined = out.join('\n').trim();
  if (joined === '') return '';
  return maxChars !== undefined ? clampCodePointText(joined, maxChars) : joined;
}

/** Linear-time Vietnamese/English accent-folded ASCII normalizer for deterministic keyword matching. */
export function foldHandoffSearchText(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let normalized = raw
    .normalize('NFKC')
    .replaceAll('\u0110', 'd')
    .replaceAll('\u0111', 'd')
    .normalize('NFD')
    .replace(COMBINING_MARKS_RE, '')
    .toLowerCase();

  let out = '';
  let lastWasSpace = true;
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    const code = ch.charCodeAt(0);
    const isAlnum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isAlnum) {
      out += ch;
      lastWasSpace = false;
    } else if (!lastWasSpace) {
      out += ' ';
      lastWasSpace = true;
    }
  }
  return out.trim();
}

/**
 * Returns true if a transcript line is empty or carries any redaction placeholder
 * (such as `[đã ẩn: email]`, `[đã ẩn: số điện thoại]`, `[đã ẩn: CCCD]`, `[redacted]`, or look-alike brackets).
 */
export function isRedactedTranscriptText(raw: unknown): boolean {
  const cleaned = sanitizeHandoffLine(raw);
  if (cleaned === '') return true;

  let folded = cleaned
    .normalize('NFKC')
    .replace(FORMAT_CHARS_RE, '')
    .replace(VARIATION_SELECTORS_RE, '');

  let bracketNormalized = '';
  for (const ch of folded) {
    if (OPEN_BRACKET_LOOKALIKES.has(ch)) {
      bracketNormalized += '[';
    } else if (CLOSE_BRACKET_LOOKALIKES.has(ch)) {
      bracketNormalized += ']';
    } else {
      bracketNormalized += ch;
    }
  }

  const skeleton = bracketNormalized
    .replaceAll('\u0110', 'd')
    .replaceAll('\u0111', 'd')
    .normalize('NFD')
    .replace(COMBINING_MARKS_RE, '')
    .toLowerCase()
    .replace(WHITESPACE_RUN_RE, ' ');

  if (skeleton.includes('[da an:') || skeleton.includes('[da an]')) return true;
  if (skeleton.includes('[redacted:') || skeleton.includes('[redacted]')) return true;
  return false;
}

/** Formats non-negative seconds as `mm:ss` (or `hh:mm:ss` for >= 1 hour). */
export function formatTimestampMmSs(seconds: number): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '00:00';
  const clamped = Math.min(HANDOFF_MAX_SECONDS, Math.floor(seconds));
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return hours > 0 ? `${two(hours)}:${two(mins)}:${two(secs)}` : `${two(mins)}:${two(secs)}`;
}

export function extractLinkedHandoffTargets(links: readonly MeetingLink[]): LinkedHandoffTargets {
  let deal: MeetingLink | null = null;
  let project: MeetingLink | null = null;
  const parties: MeetingLink[] = [];
  const seenParties = new Set<string>();
  for (const link of links) {
    if (link.kind === 'deal' && deal === null) {
      deal = link;
    } else if (link.kind === 'project' && project === null) {
      project = link;
    } else if (link.kind === 'party' && !seenParties.has(link.targetId)) {
      seenParties.add(link.targetId);
      parties.push(link);
    }
  }
  return { deal, project, parties };
}

/** Validates a real calendar `YYYY-MM-DD` date string (rejects impossible dates like `2026-02-30`). */
export function normalizeHandoffIsoDay(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = ISO_DAY_RE.exec(trimmed);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    return null;
  }
  return trimmed;
}

/** Converts a valid `YYYY-MM-DD` local day into a UTC ISO datetime at 17:00 Asia/Ho_Chi_Minh (10:00Z). */
export function handoffDayToDueIso(raw: string | null | undefined): string | undefined {
  const valid = normalizeHandoffIsoDay(raw);
  if (!valid) return undefined;
  return `${valid}T10:00:00.000Z`;
}

/**
 * Resolves selectable meeting evidence for a handoff kind (ADR-0047 published-only boundary):
 * - Published decisions ONLY (`results.published.decisions`).
 * - Published open action items ONLY (`results.items`: stage === 'published', non-dismissed, taskId === null).
 *   Unpublished draft items stay in `meetings.action_item.accept` so AI taint is preserved (ADR-0047 section 8).
 * - Marked highlights resolved against published, non-redacted transcript lines with `[mm:ss]` timestamps.
 */
export function buildHandoffEvidenceBundle(input: {
  kind: HandoffDraftKind;
  isRecorder: boolean;
  results: MeetingResults | null | undefined;
  highlights: readonly Highlight[] | null | undefined;
  segments: readonly TranscriptSegment[] | null | undefined;
}): HandoffEvidenceBundle {
  const decisions: HandoffDecisionEvidence[] = [];
  const rawDecisions = input.results?.published?.decisions ?? [];
  for (let i = 0; i < rawDecisions.length && decisions.length < HANDOFF_MAX_DECISIONS; i += 1) {
    const clean = sanitizeHandoffLine(rawDecisions[i], 300);
    if (clean === '' || isRedactedTranscriptText(clean)) continue;
    decisions.push({ id: `decision:${i}`, index: i, text: clean });
  }

  const actionItems: HandoffActionItemEvidence[] = [];
  const rawItems: readonly ActionItemView[] = input.results?.items ?? [];
  for (const item of rawItems) {
    if (actionItems.length >= HANDOFF_MAX_ACTION_ITEMS) break;
    if (item.status === 'dismissed') continue;
    if (item.taskId !== null) continue;
    if (item.stage !== 'published') continue;
    const title = sanitizeHandoffLine(item.title, HANDOFF_TASK_TITLE_MAX);
    if (title === '' || isRedactedTranscriptText(title)) continue;
    const who = sanitizeHandoffLine(item.who, 80);
    const whenDate = normalizeHandoffIsoDay(item.whenDate);
    const transcriptSeconds =
      typeof item.transcriptSeconds === 'number' &&
      Number.isFinite(item.transcriptSeconds) &&
      item.transcriptSeconds >= 0
        ? Math.min(HANDOFF_MAX_SECONDS, Math.floor(item.transcriptSeconds))
        : null;
    actionItems.push({
      id: `item:${item.id}`,
      itemId: item.id,
      title,
      who: isRedactedTranscriptText(who) ? '' : who,
      whenDate,
      transcriptSeconds,
      stage: item.stage,
    });
  }

  const eligibleSegments: TranscriptSegment[] = [];
  for (const seg of input.segments ?? []) {
    if (!seg || typeof seg !== 'object') continue;
    if (seg.stage !== 'published') continue;
    if (typeof seg.startSeconds !== 'number' || !Number.isFinite(seg.startSeconds) || seg.startSeconds < 0) continue;
    if (isRedactedTranscriptText(seg.text)) continue;
    eligibleSegments.push(seg);
  }

  const sortedHighlights = [...(input.highlights ?? [])].sort((a, b) => {
    if (a.startSeconds !== b.startSeconds) return a.startSeconds - b.startSeconds;
    if (a.endSeconds !== b.endSeconds) return a.endSeconds - b.endSeconds;
    return a.id.localeCompare(b.id);
  });

  const highlights: HandoffHighlightEvidence[] = [];
  const seenHighlightKeys = new Set<string>();

  for (const hl of sortedHighlights) {
    if (highlights.length >= HANDOFF_MAX_HIGHLIGHTS) break;
    if (
      typeof hl.startSeconds !== 'number' ||
      typeof hl.endSeconds !== 'number' ||
      !Number.isFinite(hl.startSeconds) ||
      !Number.isFinite(hl.endSeconds) ||
      hl.startSeconds < 0 ||
      hl.endSeconds < hl.startSeconds
    ) {
      continue;
    }
    const rangeStart = Math.max(0, Math.ceil(hl.startSeconds));
    const rangeEnd = Math.floor(hl.endSeconds);
    if (rangeStart > rangeEnd) continue;

    const matchedTexts: string[] = [];
    let firstSpeaker = '';
    let firstSecond: number | null = null;
    let resolvedStage: 'draft' | 'published' = 'published';

    for (const seg of eligibleSegments) {
      const segSecond = Math.floor(seg.startSeconds);
      if (segSecond < rangeStart || segSecond > rangeEnd) continue;
      const cleanLine = sanitizeHandoffLine(seg.text, HANDOFF_HIGHLIGHT_EXCERPT_MAX);
      if (cleanLine === '' || isRedactedTranscriptText(cleanLine)) continue;
      matchedTexts.push(cleanLine);
      if (firstSecond === null) {
        firstSecond = segSecond;
        resolvedStage = seg.stage;
        const cleanSpeaker = sanitizeHandoffLine(seg.speakerLabel, 60);
        if (
          cleanSpeaker !== '' &&
          !isRedactedTranscriptText(cleanSpeaker) &&
          !GENERIC_SPEAKER_RE.test(foldHandoffSearchText(cleanSpeaker))
        ) {
          firstSpeaker = cleanSpeaker;
        }
      }
    }

    if (matchedTexts.length === 0 || firstSecond === null) continue;
    const excerpt = sanitizeHandoffLine(matchedTexts.join(' '), HANDOFF_HIGHLIGHT_EXCERPT_MAX);
    if (excerpt === '' || isRedactedTranscriptText(excerpt)) continue;

    const dedupeKey = `${firstSecond}\u0000${excerpt}`;
    if (seenHighlightKeys.has(dedupeKey)) continue;
    seenHighlightKeys.add(dedupeKey);

    highlights.push({
      id: `highlight:${hl.id}`,
      highlightId: hl.id,
      startSeconds: firstSecond,
      endSeconds: Math.min(HANDOFF_MAX_SECONDS, rangeEnd),
      timestampLabel: formatTimestampMmSs(firstSecond),
      speakerLabel: firstSpeaker,
      text: excerpt,
      stage: resolvedStage,
    });
  }

  return { decisions, actionItems, highlights };
}

/**
 * Linear-time, ReDoS-free deterministic starter contract kind matcher for `SIGN_STARTER_TEMPLATE_KINDS`.
 * Matches accent-folded whole phrases using space-padded `indexOf` (O(N), zero regex backtracking).
 */
interface SignKeywordRule {
  readonly kind: SignStarterTemplateKind;
  readonly phrases: readonly string[];
}

const SIGN_KEYWORD_RULES: readonly SignKeywordRule[] = [
  {
    kind: 'combined_acceptance_liquidation',
    phrases: [
      'nghiem thu va thanh ly',
      'nghiem thu kiem thanh ly',
      'thanh ly va nghiem thu',
      'nghiem thu thanh ly',
      'acceptance and liquidation',
      'combined acceptance',
    ],
  },
  {
    kind: 'liquidation_minutes',
    phrases: [
      'bien ban thanh ly',
      'thanh ly hop dong',
      'thanh ly',
      'cham dut hop dong',
      'liquidation',
      'contract termination',
      'settlement minutes',
    ],
  },
  {
    kind: 'employee_asset_handover',
    phrases: [
      'ban giao tai san',
      'cap phat thiet bi',
      'ban giao thiet bi',
      'asset handover',
      'equipment handover',
    ],
  },
  {
    kind: 'acceptance_minutes',
    phrases: [
      'bien ban nghiem thu',
      'nghiem thu',
      'bien ban ban giao',
      'ban giao',
      'acceptance minutes',
      'acceptance',
      'handover',
      'sign off',
    ],
  },
  {
    kind: 'internal_employee_nda',
    phrases: [
      'bao mat nhan su',
      'bao mat nhan vien',
      'employee nda',
      'staff nda',
    ],
  },
  {
    kind: 'nda_mutual',
    phrases: [
      'thoa thuan bao mat',
      'hop dong bao mat',
      'bao mat thong tin',
      'bao mat',
      'khong tiet lo',
      'nda',
      'confidentiality',
      'confidential',
      'non disclosure',
    ],
  },
  {
    kind: 'freelancer_contract',
    phrases: [
      'hop dong cong tac vien',
      'cong tac vien',
      'ctv',
      'khoan viec',
      'thue ngoai',
      'freelancer',
      'independent contractor',
      'contractor agreement',
    ],
  },
  {
    kind: 'office_house_lease',
    phrases: [
      'thue van phong',
      'thue mat bang',
      'cho thue van phong',
      'thue nha o',
      'thue nha xuong',
      'office lease',
      'house lease',
      'lease agreement',
      'rental agreement',
    ],
  },
  {
    kind: 'goods_purchase',
    phrases: [
      'mua ban hang hoa',
      'hop dong mua ban',
      'mua ban thiet bi',
      'cung cap hang hoa',
      'goods purchase',
      'purchase agreement',
      'sale of goods',
    ],
  },
  {
    kind: 'business_cooperation',
    phrases: [
      'hop tac kinh doanh',
      'hop dong dai ly',
      'dai ly phan phoi',
      'nha phan phoi',
      'business cooperation',
      'agency agreement',
      'distribution agreement',
    ],
  },
  {
    kind: 'internal_advance_request',
    phrases: [
      'de nghi tam ung',
      'tam ung',
      'advance request',
    ],
  },
  {
    kind: 'company_handbook_ack',
    phrases: [
      'noi quy lao dong',
      'so tay nhan vien',
      'company handbook',
      'employee handbook',
    ],
  },
  {
    kind: 'internal_signing_auth',
    phrases: [
      'giay uy quyen',
      'uy quyen ky',
      'signing authorization',
      'power of attorney',
    ],
  },
  {
    kind: 'service_agreement',
    phrases: [
      'hop dong dich vu',
      'thoa thuan dich vu',
      'hop dong',
      'phu luc',
      'ky so',
      'ky ket',
      'service agreement',
      'contract',
      'agreement',
      'sow',
      'msa',
      'esign',
    ],
  },
];

export function suggestSignTemplateKind(corpus: string): SignTemplateSuggestion {
  const folded = foldHandoffSearchText(corpus);
  if (folded === '') {
    return { kind: 'service_agreement', matched: false, matchedKeywords: [] };
  }
  const padded = ` ${folded} `;
  for (const rule of SIGN_KEYWORD_RULES) {
    if (!SIGN_STARTER_TEMPLATE_KINDS.includes(rule.kind)) continue;
    const hits: string[] = [];
    for (const phrase of rule.phrases) {
      if (padded.includes(` ${phrase} `)) {
        hits.push(phrase);
      }
    }
    if (hits.length > 0) {
      return { kind: rule.kind, matched: true, matchedKeywords: hits };
    }
  }
  return { kind: 'service_agreement', matched: false, matchedKeywords: [] };
}

/** Builds CRM contact autofill options for `<ContractDrafterDialog>` from linked CRM parties + lazy search results. */
export function buildHandoffCrmContacts(input: {
  linkedParties: readonly MeetingLink[];
  searchedParties?: ReadonlyArray<{ id: string; name: string; kind: 'organization' | 'person'; taxCode: string | null }> | undefined;
  dealParty?: { id: string; name: string } | null | undefined;
  fallbackLabel: string;
}): SignCrmAutofillContact[] {
  const byId = new Map<string, { id: string; name: string; kind: 'organization' | 'person'; taxCode: string | null }>();
  for (const party of input.searchedParties ?? []) {
    byId.set(party.id, party);
  }
  const out: SignCrmAutofillContact[] = [];
  const seen = new Set<string>();

  for (const link of input.linkedParties) {
    if (seen.has(link.targetId)) continue;
    seen.add(link.targetId);
    const enriched = byId.get(link.targetId);
    const name = sanitizeHandoffLine(enriched?.name ?? link.label, 120) || input.fallbackLabel;
    out.push({
      id: link.targetId,
      name,
      ...(enriched?.kind ? { kind: enriched.kind } : {}),
      ...(enriched?.taxCode ? { taxCode: enriched.taxCode } : {}),
    });
  }

  if (input.dealParty && input.dealParty.id && !seen.has(input.dealParty.id)) {
    seen.add(input.dealParty.id);
    const enriched = byId.get(input.dealParty.id);
    const name = sanitizeHandoffLine(enriched?.name ?? input.dealParty.name, 120) || input.fallbackLabel;
    out.push({
      id: input.dealParty.id,
      name,
      ...(enriched?.kind ? { kind: enriched.kind } : {}),
      ...(enriched?.taxCode ? { taxCode: enriched.taxCode } : {}),
    });
  }

  return out;
}

export interface BoundedTextAssemblyResult {
  readonly text: string;
  readonly truncated: boolean;
}

export interface QuoteDraftNotesResult {
  readonly notes: string;
  readonly truncated: boolean;
}

/**
 * Shared whole-line section assembler with bounded length and reserved space for timestamped citations
 * so citations and links are never cut mid-line or silently dropped by long decision lists.
 */
function assembleBoundedSections(input: {
  maxChars: number;
  header: string;
  decisionHeading: string;
  decisionLines: readonly string[];
  itemHeading: string;
  itemLines: readonly string[];
  highlightHeading: string;
  highlightLines: readonly string[];
}): BoundedTextAssemblyResult {
  const { maxChars, header, decisionHeading, decisionLines, itemHeading, itemLines, highlightHeading, highlightLines } =
    input;

  const buildSections = (dLines: readonly string[], iLines: readonly string[], hLines: readonly string[]): string => {
    const sections: string[] = [];
    if (header) sections.push(header);
    if (dLines.length > 0) sections.push([decisionHeading, ...dLines].join('\n'));
    if (iLines.length > 0) sections.push([itemHeading, ...iLines].join('\n'));
    if (hLines.length > 0) sections.push([highlightHeading, ...hLines].join('\n'));
    return sanitizeHandoffMultiline(sections.join('\n\n'));
  };

  const full = buildSections(decisionLines, itemLines, highlightLines);
  if (full.length <= maxChars) {
    return { text: full, truncated: false };
  }

  const fitLinesWithin = (
    heading: string,
    lines: readonly string[],
    budget: number,
  ): { kept: string[]; used: number } => {
    if (lines.length === 0 || budget <= heading.length + 1) return { kept: [], used: 0 };
    const kept: string[] = [];
    let used = heading.length;
    for (const line of lines) {
      const nextUsed = used + 1 + line.length;
      if (nextUsed > budget) break;
      kept.push(line);
      used = nextUsed;
    }
    return { kept, used: kept.length > 0 ? used : 0 };
  };

  let remaining = maxChars;
  if (header) {
    remaining -= header.length;
  }

  let reservedHighlights: string[] = [];
  if (highlightLines.length > 0) {
    const sep = header ? 2 : 0;
    const minHighlightNeeded = highlightHeading.length + 1 + highlightLines[0]!.length;
    const highlightBudget = Math.min(
      Math.max(0, remaining - sep),
      Math.max(minHighlightNeeded, Math.floor(maxChars * 0.4)),
    );
    const fitted = fitLinesWithin(highlightHeading, highlightLines, highlightBudget);
    reservedHighlights = fitted.kept;
    if (fitted.used > 0) {
      remaining -= sep + fitted.used;
    }
  }

  let keptDecisions: string[] = [];
  if (decisionLines.length > 0) {
    const sep = header ? 2 : 0;
    const fitted = fitLinesWithin(decisionHeading, decisionLines, Math.max(0, remaining - sep));
    keptDecisions = fitted.kept;
    if (fitted.used > 0) {
      remaining -= sep + fitted.used;
    }
  }

  let keptItems: string[] = [];
  if (itemLines.length > 0) {
    const sep = header || keptDecisions.length > 0 ? 2 : 0;
    const fitted = fitLinesWithin(itemHeading, itemLines, Math.max(0, remaining - sep));
    keptItems = fitted.kept;
    if (fitted.used > 0) {
      remaining -= sep + fitted.used;
    }
  }

  const keptHighlights = [...reservedHighlights];
  for (let i = reservedHighlights.length; i < highlightLines.length; i += 1) {
    const candidate = highlightLines[i]!;
    const sep = keptHighlights.length === 0 ? (header || keptDecisions.length > 0 || keptItems.length > 0 ? 2 : 0) : 0;
    const extra = keptHighlights.length === 0 ? sep + highlightHeading.length + 1 + candidate.length : 1 + candidate.length;
    if (extra > remaining) break;
    keptHighlights.push(candidate);
    remaining -= extra;
  }

  const bounded = clampCodePointText(buildSections(keptDecisions, keptItems, keptHighlights), maxChars);
  const truncated =
    keptDecisions.length < decisionLines.length ||
    keptItems.length < itemLines.length ||
    keptHighlights.length < highlightLines.length;
  return { text: bounded, truncated };
}

/**
 * Assembles customer-facing reference notes for a Quote draft, strictly within `QUOTE_TEXT_MAX` without
 * cutting lines mid-sentence, reserving room for `[mm:ss]` citations, and reporting `truncated` when any
 * selected lines could not fit.
 */
export function assembleQuoteDraftNotesWithMeta(input: {
  locale: MeetingHandoffLocale;
  meetingTitle: string;
  decisions: readonly HandoffDecisionEvidence[];
  actionItems: readonly HandoffActionItemEvidence[];
  highlights: readonly HandoffHighlightEvidence[];
}): QuoteDraftNotesResult {
  const isVi = input.locale === 'vi';
  const cleanTitle = sanitizeHandoffLine(input.meetingTitle, 160);
  const header = cleanTitle ? (isVi ? `Tham chiếu cuộc họp: ${cleanTitle}` : `Meeting reference: ${cleanTitle}`) : '';
  const decisionLines = input.decisions
    .map((d) => `- ${sanitizeHandoffLine(d.text, 240)}`)
    .filter((l) => l.length > 2);
  const itemLines = input.actionItems
    .map((item) => {
      const dueSuffix = item.whenDate ? ` (${item.whenDate})` : '';
      return `- ${sanitizeHandoffLine(item.title, 200)}${dueSuffix}`;
    })
    .filter((l) => l.length > 2);
  const highlightLines = input.highlights
    .map((hl) => {
      const speaker = hl.speakerLabel ? `${hl.speakerLabel}: ` : '';
      return `- [${hl.timestampLabel}] ${speaker}"${sanitizeHandoffLine(hl.text, 260)}"`;
    })
    .filter((l) => l.length > 4);

  const res = assembleBoundedSections({
    maxChars: QUOTE_TEXT_MAX,
    header,
    decisionHeading: isVi ? 'Quyết định đã thống nhất:' : 'Agreed decisions:',
    decisionLines,
    itemHeading: isVi ? 'Hạng mục cần triển khai:' : 'Open follow-up items:',
    itemLines,
    highlightHeading: isVi ? 'Trích dẫn cuộc họp:' : 'Meeting citations:',
    highlightLines,
  });
  return { notes: res.text, truncated: res.truncated };
}

/**
 * Assembles customer-facing reference notes for a Quote draft, strictly clamped to `QUOTE_TEXT_MAX`.
 * Uses ONLY selected published decisions, selected published open items, and `[mm:ss]` published highlight citations.
 */
export function assembleQuoteDraftNotes(input: {
  locale: MeetingHandoffLocale;
  meetingTitle: string;
  decisions: readonly HandoffDecisionEvidence[];
  actionItems: readonly HandoffActionItemEvidence[];
  highlights: readonly HandoffHighlightEvidence[];
}): string {
  return assembleQuoteDraftNotesWithMeta(input).notes;
}

/**
 * Assembles a reviewable cited reference brief for eSign starter contracts, strictly from published evidence,
 * fitted whole-line within `HANDOFF_ESIGN_BRIEF_MAX` with reserved citation budget.
 */
export function assembleEsignReferenceBriefWithMeta(input: {
  locale: MeetingHandoffLocale;
  meetingTitle: string;
  templateLabel: string;
  partyLabels: readonly string[];
  dealLabel: string | null;
  decisions: readonly HandoffDecisionEvidence[];
  actionItems: readonly HandoffActionItemEvidence[];
  highlights: readonly HandoffHighlightEvidence[];
}): BoundedTextAssemblyResult {
  const isVi = input.locale === 'vi';
  const headerLines: string[] = [];
  const cleanTitle = sanitizeHandoffLine(input.meetingTitle, 160);
  if (cleanTitle) {
    headerLines.push(isVi ? `Cuộc họp nguồn: ${cleanTitle}` : `Source meeting: ${cleanTitle}`);
  }
  headerLines.push(isVi ? `Mẫu hợp đồng gợi ý: ${input.templateLabel}` : `Suggested template: ${input.templateLabel}`);
  if (input.partyLabels.length > 0) {
    headerLines.push(
      isVi
        ? `Khách hàng / đối tác liên quan: ${input.partyLabels.join(', ')}`
        : `Linked customer / party: ${input.partyLabels.join(', ')}`,
    );
  }
  if (input.dealLabel) {
    headerLines.push(isVi ? `Cơ hội liên quan: ${input.dealLabel}` : `Linked deal: ${input.dealLabel}`);
  }

  const decisionLines = input.decisions
    .map((d) => `- ${sanitizeHandoffLine(d.text, 260)}`)
    .filter((l) => l.length > 2);
  const itemLines = input.actionItems
    .map((item) => `- ${sanitizeHandoffLine(item.title, 220)}${item.whenDate ? ` (${item.whenDate})` : ''}`)
    .filter((l) => l.length > 2);
  const highlightLines = input.highlights
    .map((hl) => {
      const speaker = hl.speakerLabel ? `${hl.speakerLabel}: ` : '';
      return `- [${hl.timestampLabel}] ${speaker}"${sanitizeHandoffLine(hl.text, 280)}"`;
    })
    .filter((l) => l.length > 4);

  return assembleBoundedSections({
    maxChars: HANDOFF_ESIGN_BRIEF_MAX,
    header: sanitizeHandoffMultiline(headerLines.join('\n')),
    decisionHeading: isVi ? 'Điều khoản / quyết định đã công bố:' : 'Published decisions:',
    decisionLines,
    itemHeading: isVi ? 'Đầu việc cần cam kết:' : 'Open items to cover:',
    itemLines,
    highlightHeading: isVi ? 'Trích dẫn có mốc thời gian:' : 'Timestamped citations:',
    highlightLines,
  });
}

export function assembleEsignReferenceBrief(input: {
  locale: MeetingHandoffLocale;
  meetingTitle: string;
  templateLabel: string;
  partyLabels: readonly string[];
  dealLabel: string | null;
  decisions: readonly HandoffDecisionEvidence[];
  actionItems: readonly HandoffActionItemEvidence[];
  highlights: readonly HandoffHighlightEvidence[];
}): string {
  return assembleEsignReferenceBriefWithMeta(input).text;
}

/** Builds an in-org meeting deep-link path (or full URL when a safe http/https origin is passed) with `?t=<sec>`. */
export function buildMeetingTimestampPath(
  slug: string,
  meetingId: string,
  seconds: number,
  origin?: string | null,
): string {
  const safeSec = Number.isFinite(seconds) && seconds > 0 ? Math.min(HANDOFF_MAX_SECONDS, Math.floor(seconds)) : 0;
  const path = `/${encodeURIComponent(slug)}/meetings/${encodeURIComponent(meetingId)}?t=${safeSec}`;
  if (typeof origin === 'string' && /^https?:\/\/[^\s/]+$/i.test(origin.trim())) {
    return `${origin.trim()}${path}`;
  }
  return path;
}

/**
 * Assembles the prefilled Project Task title, structured plain-text description (with readable `/$slug/meetings/$id?t=<sec>` links),
 * optional due day (`YYYY-MM-DD`), and optional checklist lines from selected evidence.
 */
export function assembleProjectTaskDraft(input: {
  locale: MeetingHandoffLocale;
  slug: string;
  meetingId: string;
  meetingTitle: string;
  origin?: string | null | undefined;
  decisions: readonly HandoffDecisionEvidence[];
  actionItems: readonly HandoffActionItemEvidence[];
  highlights: readonly HandoffHighlightEvidence[];
}): {
  title: string;
  description: string;
  descriptionTruncated: boolean;
  dueDate: string;
  checklistText: string;
} {
  const isVi = input.locale === 'vi';
  const cleanMeetingTitle = sanitizeHandoffLine(input.meetingTitle, HANDOFF_TASK_TITLE_MAX);
  const firstItem = input.actionItems[0];
  const firstDecision = input.decisions[0];
  const title = sanitizeHandoffLine(
    firstItem?.title ?? firstDecision?.text ?? (cleanMeetingTitle ? (isVi ? `Theo dõi: ${cleanMeetingTitle}` : `Follow up: ${cleanMeetingTitle}`) : ''),
    HANDOFF_TASK_TITLE_MAX,
  );

  const dueDate = firstItem?.whenDate ?? input.actionItems.find((item) => item.whenDate !== null)?.whenDate ?? '';

  const safeOrigin =
    typeof input.origin === 'string' && /^https?:\/\/[^\s/]+$/i.test(input.origin.trim()) ? input.origin.trim() : '';
  const baseMeetingLink = `${safeOrigin}/${encodeURIComponent(input.slug)}/meetings/${encodeURIComponent(input.meetingId)}`;
  const header = isVi
    ? `Nguồn cuộc họp: ${cleanMeetingTitle || input.meetingId} (${baseMeetingLink})`
    : `Source meeting: ${cleanMeetingTitle || input.meetingId} (${baseMeetingLink})`;

  const decisionLines = input.decisions
    .map((d) => `- ${sanitizeHandoffLine(d.text, 300)}`)
    .filter((l) => l.length > 2);

  const itemLines = input.actionItems
    .map((item) => {
      const meta: string[] = [];
      if (item.who) meta.push(item.who);
      if (item.whenDate) meta.push(item.whenDate);
      if (item.transcriptSeconds !== null) {
        const ts = formatTimestampMmSs(item.transcriptSeconds);
        meta.push(`[${ts}] ${buildMeetingTimestampPath(input.slug, input.meetingId, item.transcriptSeconds, safeOrigin)}`);
      }
      const suffix = meta.length > 0 ? ` (${meta.join(' | ')})` : '';
      return `- ${sanitizeHandoffLine(item.title, 260)}${suffix}`;
    })
    .filter((l) => l.length > 2);

  const highlightLines = input.highlights
    .map((hl) => {
      const link = buildMeetingTimestampPath(input.slug, input.meetingId, hl.startSeconds, safeOrigin);
      const speaker = hl.speakerLabel ? `${hl.speakerLabel}: ` : '';
      return `- [${hl.timestampLabel}] ${speaker}"${sanitizeHandoffLine(hl.text, 300)}" (${link})`;
    })
    .filter((l) => l.length > 4);

  const assembled = assembleBoundedSections({
    maxChars: HANDOFF_TASK_DESCRIPTION_MAX,
    header,
    decisionHeading: isVi ? 'Quyết định đã thống nhất:' : 'Agreed decisions:',
    decisionLines,
    itemHeading: isVi ? 'Hạng mục hành động:' : 'Action items:',
    itemLines,
    highlightHeading: isVi ? 'Trích dẫn có mốc thời gian:' : 'Timestamped citations:',
    highlightLines,
  });

  const checklistLines: string[] = [];
  for (const item of input.actionItems) {
    if (checklistLines.length >= TASK_CHECKLIST_STEPS_MAX) break;
    const step = sanitizeHandoffLine(item.title, TASK_CHECKLIST_STEP_MAX);
    if (step) checklistLines.push(step);
  }

  return {
    title,
    description: assembled.text,
    descriptionTruncated: assembled.truncated,
    dueDate,
    checklistText: checklistLines.join('\n'),
  };
}

/** Parses newline-separated checklist text into valid `orpc.tasks.create` checklist items. */
export function parseProjectTaskChecklist(raw: string): ProjectTaskChecklistDraftItem[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const out: ProjectTaskChecklistDraftItem[] = [];
  for (const line of lines) {
    if (out.length >= TASK_CHECKLIST_STEPS_MAX) break;
    const stripped = line.replace(/^\s*(?:[-*•]\s*)?(?:\[\s?[xX]?\s?\]\s*)?/, '');
    const clean = sanitizeHandoffLine(stripped, TASK_CHECKLIST_STEP_MAX);
    if (clean !== '') {
      out.push({ text: clean, done: false });
    }
  }
  return out;
}

/** Generates an RFC 4122 v4 UUID for idempotency keys, optionally avoiding a previously used key. */
export function createHandoffUuid(avoid?: string | null): string {
  const generate = (): string => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = Math.floor(Math.random() * 16);
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  };
  let next = generate();
  for (let attempt = 0; attempt < 4 && avoid && next === avoid; attempt += 1) {
    next = generate();
  }
  return next;
}

export interface MeetingHandoffCopy {
  readonly barTitle: string;
  readonly barHint: string;
  readonly buttons: Record<HandoffDraftKind, string>;
  readonly dialogCloseLabel: string;
  readonly dialogTitles: Record<HandoffDraftKind, string>;
  readonly dialogDescriptions: Record<HandoffDraftKind, string>;
  readonly evidenceSectionTitle: string;
  readonly evidenceLoading: string;
  readonly evidenceError: string;
  readonly linksError: string;
  readonly retryButton: string;
  readonly loadingRecord: string;
  readonly evidenceEmpty: string;
  readonly evidenceDecisionsLabel: string;
  readonly evidenceActionItemsLabel: string;
  readonly evidenceHighlightsLabel: string;
  readonly evidencePublishedNote: string;
  readonly audienceWarningBody: string;
  readonly audienceAckLabel: string;
  readonly audienceAckRequiredError: string;
  readonly resyncEvidenceButton: string;
  readonly draftBadge: string;
  readonly unnamedRecord: string;
  readonly copySuccessToast: string;
  readonly copyFailedToast: string;
  readonly cancelButton: string;
  readonly quote: {
    readonly linkedDealLabel: string;
    readonly linkedCustomerLabel: string;
    readonly noDealNotice: string;
    readonly noCrmLinkNotice: string;
    readonly openCustomerLink: string;
    readonly openDealsLink: string;
    readonly notesLabel: string;
    readonly notesPlaceholder: string;
    readonly truncatedNotice: string;
    readonly charCount: (current: number, max: number) => string;
    readonly saveDraftButton: string;
    readonly copyAndOpenButton: string;
    readonly savedToast: string;
  };
  readonly esign: {
    readonly templateLabel: string;
    readonly suggestedBadge: string;
    readonly briefLabel: string;
    readonly briefPlaceholder: string;
    readonly truncatedNotice: string;
    readonly copyBriefButton: string;
    readonly openDrafterButton: string;
    readonly openTemplatesLink: string;
    readonly openEnvelopesLink: string;
    readonly neverAutoSendHint: string;
    readonly crmContactsHint: (count: number) => string;
  };
  readonly projectTask: {
    readonly projectLabel: string;
    readonly projectPlaceholder: string;
    readonly projectsLoading: string;
    readonly projectsError: string;
    readonly linkedProjectUnavailableNotice: string;
    readonly noProjectsNotice: string;
    readonly openProjectsLink: string;
    readonly titleLabel: string;
    readonly titlePlaceholder: string;
    readonly titleRequiredError: string;
    readonly projectRequiredError: string;
    readonly descriptionLabel: string;
    readonly descriptionPlaceholder: string;
    readonly descriptionTruncatedNotice: string;
    readonly dueDateLabel: string;
    readonly dueDateInvalidError: string;
    readonly checklistLabel: string;
    readonly checklistPlaceholder: string;
    readonly checklistHint: string;
    readonly submitButton: string;
    readonly retryAttachButton: string;
    readonly partialFailureNotice: string;
    readonly createdSuccessTitle: string;
    readonly openProjectLink: string;
    readonly openTaskLink: string;
    readonly createdToast: string;
    readonly attachedRetryToast: string;
  };
  readonly templateKindLabels: Record<SignStarterTemplateKind, string>;
}

const VI_TEMPLATE_LABELS: Record<SignStarterTemplateKind, string> = {
  service_agreement: 'Hợp đồng dịch vụ',
  office_house_lease: 'Hợp đồng thuê văn phòng / nhà',
  nda_mutual: 'Thỏa thuận bảo mật hai chiều (NDA)',
  acceptance_minutes: 'Biên bản nghiệm thu',
  liquidation_minutes: 'Biên bản thanh lý hợp đồng',
  freelancer_contract: 'Hợp đồng cộng tác viên / khoán việc',
  goods_purchase: 'Hợp đồng mua bán hàng hóa',
  business_cooperation: 'Hợp đồng hợp tác kinh doanh / đại lý',
  combined_acceptance_liquidation: 'Biên bản nghiệm thu kiêm thanh lý',
  internal_advance_request: 'Giấy đề nghị tạm ứng nội bộ',
  employee_asset_handover: 'Biên bản bàn giao tài sản nhân sự',
  internal_employee_nda: 'Cam kết bảo mật nhân sự',
  company_handbook_ack: 'Xác nhận nội quy lao động',
  internal_signing_auth: 'Giấy ủy quyền ký kết nội bộ',
};

const EN_TEMPLATE_LABELS: Record<SignStarterTemplateKind, string> = {
  service_agreement: 'Service Agreement',
  office_house_lease: 'Office / House Lease',
  nda_mutual: 'Mutual NDA',
  acceptance_minutes: 'Acceptance Minutes',
  liquidation_minutes: 'Contract Liquidation Minutes',
  freelancer_contract: 'Freelancer / Contractor Agreement',
  goods_purchase: 'Goods Purchase Agreement',
  business_cooperation: 'Business Cooperation / Agency Agreement',
  combined_acceptance_liquidation: 'Combined Acceptance & Liquidation Minutes',
  internal_advance_request: 'Internal Advance Request',
  employee_asset_handover: 'Employee Asset Handover',
  internal_employee_nda: 'Employee Confidentiality NDA',
  company_handbook_ack: 'Company Handbook Acknowledgement',
  internal_signing_auth: 'Internal Signing Authorization',
};

const VI_COPY: MeetingHandoffCopy = {
  barTitle: 'Chuyển nhanh sang chứng từ & công việc',
  barHint: 'Điền sẵn trích dẫn từ cuộc họp để bạn rà soát và xác nhận trước khi lưu.',
  buttons: {
    quote: 'Tạo nháp Báo giá',
    esign: 'Soạn Hợp đồng ký số',
    project_task: 'Tạo Công việc dự án',
  },
  dialogCloseLabel: 'Đóng hộp thoại tạo nháp',
  dialogTitles: {
    quote: 'Tạo nháp Báo giá từ cuộc họp',
    esign: 'Soạn Hợp đồng ký số từ cuộc họp',
    project_task: 'Tạo Công việc dự án từ cuộc họp',
  },
  dialogDescriptions: {
    quote: 'Chọn quyết định đã công bố và trích dẫn để đính kèm vào ghi chú báo giá nháp. Bạn tự nhập đơn giá sau khi mở.',
    esign: 'Gợi ý mẫu hợp đồng từ nội dung cuộc họp và chuẩn bị tóm tắt trích dẫn. Không tự động gửi ký.',
    project_task: 'Chọn dự án và rà soát mô tả có liên kết mốc thời gian cuộc họp trước khi tạo công việc.',
  },
  evidenceSectionTitle: 'Bằng chứng & trích dẫn từ cuộc họp',
  evidenceLoading: 'Đang tải quyết định và trích dẫn cuộc họp...',
  evidenceError: 'Không thể tải đầy đủ quyết định hoặc bản chép lời của cuộc họp.',
  linksError: 'Không thể tải danh sách hồ sơ liên kết của cuộc họp.',
  retryButton: 'Thử lại',
  loadingRecord: 'Đang tải tên...',
  evidenceEmpty: 'Chưa có quyết định đã công bố hoặc trích dẫn phù hợp. Bạn vẫn có thể nhập nội dung trực tiếp bên dưới.',
  evidenceDecisionsLabel: 'Quyết định đã công bố',
  evidenceActionItemsLabel: 'Hạng mục cần làm',
  evidenceHighlightsLabel: 'Đoạn đánh dấu có mốc thời gian',
  evidencePublishedNote: 'Chỉ dùng nội dung đã công bố (ADR-0047) và bỏ qua dòng đã ẩn thông tin nhạy cảm.',
  audienceWarningBody: 'Cuộc họp này giới hạn cho người tham dự. Báo giá, hợp đồng hoặc công việc dự án có thể hiển thị cho nhiều thành viên hơn trong tổ chức.',
  audienceAckLabel: 'Tôi xác nhận chia sẻ nội dung đã chọn sang chứng từ / công việc này.',
  audienceAckRequiredError: 'Vui lòng đánh dấu xác nhận chia sẻ nội dung từ cuộc họp giới hạn người dự trước khi lưu.',
  resyncEvidenceButton: 'Cập nhật lại theo mục đã chọn',
  draftBadge: 'Nháp',
  unnamedRecord: 'Bản ghi chưa đặt tên',
  copySuccessToast: 'Đã sao chép nội dung trích dẫn.',
  copyFailedToast: 'Không thể sao chép vào bộ nhớ tạm. Vui lòng sao chép thủ công.',
  cancelButton: 'Đóng',
  quote: {
    linkedDealLabel: 'Cơ hội đã gắn',
    linkedCustomerLabel: 'Khách hàng đã gắn',
    noDealNotice: 'Cuộc họp mới gắn Khách hàng và chưa có Cơ hội. Bạn có thể sao chép ghi chú rồi tạo Báo giá từ trang Khách hàng hoặc danh sách Cơ hội.',
    noCrmLinkNotice: 'Cuộc họp chưa gắn Cơ hội hoặc Khách hàng. Bạn có thể sao chép ghi chú trích dẫn và mở danh sách Cơ hội.',
    openCustomerLink: 'Mở trang Khách hàng',
    openDealsLink: 'Mở danh sách Cơ hội',
    notesLabel: 'Ghi chú tham chiếu trên Báo giá nháp',
    notesPlaceholder: 'Nhập hoặc chỉnh sửa ghi chú tham chiếu kèm trích dẫn cuộc họp...',
    truncatedNotice: 'Một số mục đã chọn vượt quá giới hạn ký tự ghi chú Báo giá nên đã được lược gọn theo từng dòng để giữ lại trích dẫn mốc thời gian.',
    charCount: (current, max) => `${current}/${max} ký tự`,
    saveDraftButton: 'Lưu nháp Báo giá',
    copyAndOpenButton: 'Sao chép ghi chú & mở Báo giá',
    savedToast: 'Đã lưu Báo giá nháp. Đang mở chi tiết Cơ hội.',
  },
  esign: {
    templateLabel: 'Loại mẫu hợp đồng khởi tạo',
    suggestedBadge: 'Gợi ý theo nội dung họp',
    briefLabel: 'Tóm tắt trích dẫn tham chiếu (đã công bố)',
    briefPlaceholder: 'Tóm tắt quyết định và trích dẫn có mốc thời gian để đối chiếu khi soạn hợp đồng...',
    truncatedNotice: 'Một số mục đã chọn vượt quá giới hạn ký tự tóm tắt nên đã được lược gọn theo từng dòng để giữ lại trích dẫn mốc thời gian.',
    copyBriefButton: 'Sao chép tóm tắt trích dẫn',
    openDrafterButton: 'Mở trình soạn Hợp đồng',
    openTemplatesLink: 'Thư viện mẫu ký số',
    openEnvelopesLink: 'Danh sách hồ sơ ký số',
    neverAutoSendHint: 'Hồ sơ chỉ tạo ở trạng thái nháp trong trình soạn; không bao giờ tự gửi cho người ký.',
    crmContactsHint: (count) => `Sẵn sàng điền nhanh ${count} liên hệ CRM từ cuộc họp.`,
  },
  projectTask: {
    projectLabel: 'Dự án tiếp nhận',
    projectPlaceholder: 'Chọn một dự án...',
    projectsLoading: 'Đang tải danh sách dự án...',
    projectsError: 'Không thể tải danh sách dự án. Vui lòng thử lại.',
    linkedProjectUnavailableNotice: 'Dự án gắn với cuộc họp hiện đã lưu trữ hoặc không khả dụng. Vui lòng chọn một dự án đang hoạt động bên dưới.',
    noProjectsNotice: 'Chưa tìm thấy dự án đang hoạt động để gắn công việc.',
    openProjectsLink: 'Mở danh sách Dự án',
    titleLabel: 'Tiêu đề công việc',
    titlePlaceholder: 'Nhập tiêu đề công việc cần giao...',
    titleRequiredError: 'Vui lòng nhập tiêu đề công việc.',
    projectRequiredError: 'Vui lòng chọn dự án tiếp nhận công việc.',
    descriptionLabel: 'Mô tả kèm liên kết mốc thời gian cuộc họp',
    descriptionPlaceholder: 'Mô tả chi tiết và liên kết mốc thời gian để đội ngũ kiểm tra lại...',
    descriptionTruncatedNotice: 'Một số mục đã chọn vượt quá giới hạn ký tự mô tả nên đã được lược gọn theo từng dòng để giữ lại liên kết mốc thời gian.',
    dueDateLabel: 'Hạn hoàn thành (tùy chọn)',
    dueDateInvalidError: 'Ngày hạn hoàn thành không hợp lệ (định dạng YYYY-MM-DD hoặc dd/mm/yyyy).',
    checklistLabel: 'Danh sách việc con (tùy chọn, mỗi dòng 1 mục)',
    checklistPlaceholder: 'Mỗi dòng là một mục kiểm tra...',
    checklistHint: 'Để trống nếu không cần tạo danh sách việc con.',
    submitButton: 'Tạo & gắn vào Dự án',
    retryAttachButton: 'Thử gắn lại vào Dự án',
    partialFailureNotice: 'Công việc đã được tạo thành công nhưng chưa gắn được vào Dự án. Bấm "Thử gắn lại vào Dự án" để hoàn tất mà không tạo trùng công việc.',
    createdSuccessTitle: 'Đã tạo công việc và gắn vào dự án thành công.',
    openProjectLink: 'Mở Dự án',
    openTaskLink: 'Mở Công việc',
    createdToast: 'Đã tạo công việc và gắn vào dự án.',
    attachedRetryToast: 'Đã gắn công việc vào dự án thành công.',
  },
  templateKindLabels: VI_TEMPLATE_LABELS,
};

const EN_COPY: MeetingHandoffCopy = {
  barTitle: 'Create cited drafts & tasks',
  barHint: 'Prefills meeting citations for your review and explicit confirmation before saving.',
  buttons: {
    quote: 'Create Quote Draft',
    esign: 'Draft eSign Contract',
    project_task: 'Create Project Task',
  },
  dialogCloseLabel: 'Close handoff draft dialog',
  dialogTitles: {
    quote: 'Create Quote Draft from meeting',
    esign: 'Draft eSign Contract from meeting',
    project_task: 'Create Project Task from meeting',
  },
  dialogDescriptions: {
    quote: 'Select published decisions and citations to include in draft quote notes. You enter line amounts after opening.',
    esign: 'Suggests a starter contract template from meeting content and prepares a cited brief. Never auto-sends.',
    project_task: 'Choose a project and review the description with meeting timestamp links before creating the task.',
  },
  evidenceSectionTitle: 'Meeting evidence & citations',
  evidenceLoading: 'Loading meeting decisions and citations...',
  evidenceError: 'Could not load all meeting decisions or transcript citations.',
  linksError: 'Could not load linked records for this meeting.',
  retryButton: 'Retry',
  loadingRecord: 'Loading name...',
  evidenceEmpty: 'No published decisions or highlights available yet. You can still enter details manually below.',
  evidenceDecisionsLabel: 'Published decisions',
  evidenceActionItemsLabel: 'Open action items',
  evidenceHighlightsLabel: 'Timestamped highlights',
  evidencePublishedNote: 'Uses published content only (ADR-0047) and excludes redacted transcript lines.',
  audienceWarningBody: 'This meeting is restricted to attendees. Quotes, contracts, or project tasks may be visible to a wider audience in your organization.',
  audienceAckLabel: 'I confirm sharing the selected content into this record.',
  audienceAckRequiredError: 'Please confirm sharing content from this attendees-only meeting before saving.',
  resyncEvidenceButton: 'Refresh from selected evidence',
  draftBadge: 'Draft',
  unnamedRecord: 'Unnamed record',
  copySuccessToast: 'Copied cited content to clipboard.',
  copyFailedToast: 'Could not copy to clipboard. Please copy manually.',
  cancelButton: 'Close',
  quote: {
    linkedDealLabel: 'Linked Deal',
    linkedCustomerLabel: 'Linked Customer',
    noDealNotice: 'This meeting is linked to a Customer without a Deal. Copy the reference notes and open the Customer or Deals page to create a Quote.',
    noCrmLinkNotice: 'No Deal or Customer is linked to this meeting yet. Copy the cited notes and open Deals.',
    openCustomerLink: 'Open Customer',
    openDealsLink: 'Open Deals',
    notesLabel: 'Draft Quote reference notes',
    notesPlaceholder: 'Review or edit reference notes with meeting citations...',
    truncatedNotice: 'Some selected lines exceeded the Quote notes limit and were omitted whole-line to keep timestamped citations intact.',
    charCount: (current, max) => `${current}/${max} chars`,
    saveDraftButton: 'Save Quote Draft',
    copyAndOpenButton: 'Copy notes & open Quotes',
    savedToast: 'Quote draft saved. Opening Deal quotes.',
  },
  esign: {
    templateLabel: 'Starter contract template kind',
    suggestedBadge: 'Suggested from meeting',
    briefLabel: 'Cited reference brief (published only)',
    briefPlaceholder: 'Published decisions and timestamped citations to reference while drafting...',
    truncatedNotice: 'Some selected lines exceeded the brief limit and were omitted whole-line to keep timestamped citations intact.',
    copyBriefButton: 'Copy cited brief',
    openDrafterButton: 'Open Contract Drafter',
    openTemplatesLink: 'eSign Templates',
    openEnvelopesLink: 'eSign Envelopes',
    neverAutoSendHint: 'Contracts start as editable drafts inside the drafter and are never sent automatically.',
    crmContactsHint: (count) => `${count} linked CRM contact(s) ready for autofill.`,
  },
  projectTask: {
    projectLabel: 'Target Project',
    projectPlaceholder: 'Select a project...',
    projectsLoading: 'Loading active projects...',
    projectsError: 'Could not load projects. Please retry.',
    linkedProjectUnavailableNotice: 'The linked project is archived or unavailable. Please choose an active project below.',
    noProjectsNotice: 'No active projects available to attach this task.',
    openProjectsLink: 'Open Projects',
    titleLabel: 'Task title',
    titlePlaceholder: 'Enter task title...',
    titleRequiredError: 'Please enter a task title.',
    projectRequiredError: 'Please select a project.',
    descriptionLabel: 'Description with meeting timestamp links',
    descriptionPlaceholder: 'Structured task description with meeting citations...',
    descriptionTruncatedNotice: 'Some selected lines exceeded the task description limit and were omitted whole-line to keep timestamp links intact.',
    dueDateLabel: 'Due date (optional)',
    dueDateInvalidError: 'Please enter a valid due date (YYYY-MM-DD or dd/mm/yyyy).',
    checklistLabel: 'Checklist items (optional, one per line)',
    checklistPlaceholder: 'One checklist item per line...',
    checklistHint: 'Leave blank if no checklist steps are needed.',
    submitButton: 'Create & attach to Project',
    retryAttachButton: 'Retry attach to Project',
    partialFailureNotice: 'The task was created, but attaching it to the Project failed. Click "Retry attach to Project" to finish without creating a duplicate task.',
    createdSuccessTitle: 'Task created and attached to project.',
    openProjectLink: 'Open Project',
    openTaskLink: 'Open Task',
    createdToast: 'Task created and attached to project.',
    attachedRetryToast: 'Task attached to project.',
  },
  templateKindLabels: EN_TEMPLATE_LABELS,
};

export function getMeetingHandoffCopy(locale: MeetingHandoffLocale): MeetingHandoffCopy {
  return locale === 'vi' ? VI_COPY : EN_COPY;
}
