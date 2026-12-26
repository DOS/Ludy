// SPDX-License-Identifier: AGPL-3.0-only
// The recorder's Vy guessing generic/unidentified speaker labels in a draft transcript (#6565 Slice 2, ADR-0049 stage A):
// pure module importing no runtime, no database client, and no vendor SDK. Untrusted transcript lines, participant names,
// and calendar context sit inside runFeature's nonce-fenced subject block. Every model guess is treated as tainted data:
// code checks the label is a real generic draft speaker label, the cited second falls on that speaker's real draft line,
// contactId/kind are resolved strictly from the caller's participant allowlist (never trusted from model output), guest names
// are grounded in the transcript/context, and both suggestedName and reason pass all stealth, markup, contact, and injection guards.
import {
  SELECTOR_RE,
  escapePromptFences,
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasNegativeNumberSign,
  hasNumberWords,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
  hasUngroundedMoneyOrScaleWords,
} from '../injection-guards.ts';
import { privateText, revealPrivateText } from '../private-text.ts';
import { anyLineEchoes, citedLinesAt } from './cited-lines.ts';
import { hasBareLink } from './meeting-ask.ts';
import { inventsLink } from './link-guard.ts';
import { quotesGrounded } from './meeting-grounding.ts';
import { clock, hasContact, oneLine, plainName, type SummarySegment } from './meeting-summary.ts';
import type { BoundPorts } from './ports.ts';
import { runFeature } from './run-feature.ts';
import { safeNormalize } from '../mark-run-cap.ts';

export const SPEAKER_GUESS_LIMITS = {
  maxGuesses: 12,
  maxLabelChars: 80,
  maxNameChars: 80,
  maxReasonChars: 160,
  maxParticipants: 40,
  maxTitleChars: 200,
  maxSampleLines: 120,
  maxLineTextChars: 300,
  subjectBytes: 32_000,
  maxOutputTokens: 500,
} as const;

export function speakerGuessExpectedUsage(utf8Bytes: number): { inputTokens: number; outputTokens: number } {
  return {
    inputTokens: Math.max(400, Math.ceil(Math.max(0, utf8Bytes) / 2) + 400),
    outputTokens: SPEAKER_GUESS_LIMITS.maxOutputTokens,
  };
}

export type SpeakerGuessErrorCode =
  | 'SPEAKER_GUESS_UNPARSABLE'
  | 'SPEAKER_GUESS_NO_TRANSCRIPT'
  | 'SPEAKER_GUESS_NO_TARGETS'
  | 'SPEAKER_GUESS_TOO_LONG';

export class SpeakerGuessError extends Error {
  code: SpeakerGuessErrorCode;
  constructor(code: SpeakerGuessErrorCode) {
    super(code);
    this.name = 'SpeakerGuessError';
    this.code = code;
  }
}

export type SpeakerGuessParticipantKind = 'attendee' | 'contact' | 'guest';
export type SpeakerGuessConfidence = 'high' | 'medium' | 'low';

export interface SpeakerGuessParticipant {
  name: string;
  kind: SpeakerGuessParticipantKind;
  contactId?: string | null | undefined;
}

export interface SpeakerGuessInput {
  segments: readonly SummarySegment[];
  participants: readonly SpeakerGuessParticipant[];
  meetingTitle?: string | undefined;
  calendarContext?: string | undefined;
  language: 'vi' | 'en';
  nonce?: string | undefined;
}

export interface SpeakerGuessItem {
  label: string;
  suggestedName: string;
  contactId: string | null;
  kind: SpeakerGuessParticipantKind;
  confidence: SpeakerGuessConfidence;
  seconds: number;
  reason: string;
}

export interface SpeakerGuessAnswer {
  guesses: SpeakerGuessItem[];
  dropped: number;
}

export interface SpeakerGuessResult {
  answer: SpeakerGuessAnswer;
  usage: { inputTokens: number; outputTokens: number };
}

const GENERIC_SPEAKER_LABEL_RE =
  /^(?:người\s*nói|nguoi\s*noi|speaker|khách(?:\s*mời)?|khach(?:\s*moi)?|guest|unknown|participant|người\s*tham\s*gia|nguoi\s*tham\s*gia|user|attendee|người\s*gọi|nguoi\s*goi|caller)(?:[\s_-]*(?:\d+|[A-Za-z]))?$/iu;
const SHORT_SPEAKER_CODE_RE = /^s\d+$/iu;
const DIGIT_RE = /\p{Nd}/u;
const HAS_LETTER_RE = /\p{L}/u;
const CONFIDENCE_SET = new Set<SpeakerGuessConfidence>(['high', 'medium', 'low']);
const HONORIFIC_WORDS = new Set([
  'anh',
  'chi',
  'em',
  'chu',
  'co',
  'bac',
  'ong',
  'ba',
  'thay',
  'khach',
  'moi',
  'mr',
  'mrs',
  'ms',
  'miss',
  'dr',
  'guest',
]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Returns true when a speaker label is a generic/unidentified diarization label rather than a person's name. */
export function isGenericSpeakerLabel(raw: string): boolean {
  const cleaned = oneLine(raw.replace(/[\p{Cc}\p{Cf}]/gu, ' '), SPEAKER_GUESS_LIMITS.maxLabelChars + 1);
  if (cleaned === '' || Array.from(cleaned).length > SPEAKER_GUESS_LIMITS.maxLabelChars) return false;
  return GENERIC_SPEAKER_LABEL_RE.test(cleaned) || SHORT_SPEAKER_CODE_RE.test(cleaned);
}

function cleanFieldText(raw: string, maxChars: number): string {
  const withoutControls = raw.replace(/[\p{Cc}\p{Cf}]/gu, ' ');
  return oneLine(withoutControls, maxChars + 1);
}

// `cited` is the text a model-written field may repeat words of (a short link, a bare domain, an IP address or a word with a slash is a link nobody gave unless it holds the very same word, #8965);
// null for a field that is not model output (a participant's name from the caller's own list).
function hasUnsafeText(raw: string, cleaned: string, cited: string | null = null): boolean {
  return (
    (cited !== null && inventsLink(cleaned, cited)) ||
    hasStealthControls(raw) ||
    hasStealthControls(cleaned) ||
    hasInvisibleFormat(raw) ||
    hasInvisibleFormat(cleaned) ||
    SELECTOR_RE.test(raw) ||
    SELECTOR_RE.test(cleaned) ||
    hasPromptMarkupLeak(raw) ||
    hasPromptMarkupLeak(cleaned) ||
    hasAutonomousActionDirective(cleaned) ||
    hasContact(cleaned) ||
    hasObfuscatedContactOrLink(cleaned) ||
    hasBareLink(cleaned) ||
    hasNegativeNumberSign(cleaned) ||
    hasNumberWords(cleaned) ||
    hasUngroundedMoneyOrScaleWords(cleaned)
  );
}

function cleanParticipant(item: SpeakerGuessParticipant): SpeakerGuessParticipant | null {
  if (typeof item.name !== 'string' || item.name.length > SPEAKER_GUESS_LIMITS.maxNameChars * 4) return null;
  const cleaned = cleanFieldText(item.name, SPEAKER_GUESS_LIMITS.maxNameChars);
  if (
    cleaned === '' ||
    Array.from(cleaned).length > SPEAKER_GUESS_LIMITS.maxNameChars ||
    !HAS_LETTER_RE.test(cleaned) ||
    hasUnsafeText(item.name, cleaned)
  ) {
    return null;
  }
  const kind: SpeakerGuessParticipantKind = item.kind === 'attendee' || item.kind === 'contact' ? item.kind : 'guest';
  const contactId = kind === 'contact' && typeof item.contactId === 'string' && item.contactId.trim() !== '' ? item.contactId.trim() : null;
  return { name: cleaned, kind, contactId };
}

/** Cleans and deduplicates known meeting participants (attendees, linked CRM contacts, calendar guests). */
export function normalizeParticipants(raw: readonly SpeakerGuessParticipant[] | null | undefined): SpeakerGuessParticipant[] {
  const out: SpeakerGuessParticipant[] = [];
  const seen = new Set<string>();
  for (const entry of raw ?? []) {
    const p = cleanParticipant(entry);
    if (!p) continue;
    const key = `${p.kind}:${p.contactId ?? ''}:${safeNormalize(p.name, 'NFC').toLocaleLowerCase('vi')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
    if (out.length >= SPEAKER_GUESS_LIMITS.maxParticipants) break;
  }
  return out;
}

function escapeSubject(value: string): string {
  return escapePromptFences(value).replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function selectSampleSegments(segments: readonly SummarySegment[], targetLabels: readonly string[]): SummarySegment[] {
  if (segments.length <= SPEAKER_GUESS_LIMITS.maxSampleLines) {
    return [...segments];
  }
  const targetSet = new Set(targetLabels);
  const picked = new Set<number>();
  const perLabelCount = new Map<string, number>();

  const addWithContext = (idx: number) => {
    if (idx - 1 >= 0) picked.add(idx - 1);
    picked.add(idx);
    if (idx + 1 < segments.length) picked.add(idx + 1);
  };

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (!targetSet.has(seg.speakerLabel)) continue;
    const count = perLabelCount.get(seg.speakerLabel) ?? 0;
    if (count < 3) {
      addWithContext(i);
      perLabelCount.set(seg.speakerLabel, count + 1);
    }
  }

  for (let i = 0; i < segments.length && picked.size < SPEAKER_GUESS_LIMITS.maxSampleLines; i += 1) {
    const seg = segments[i]!;
    if (!targetSet.has(seg.speakerLabel)) continue;
    const count = perLabelCount.get(seg.speakerLabel) ?? 0;
    if (count >= 8) continue;
    if (/(?:tôi là|mình là|em là|anh là|chị là|name is|i'm|i am|chào|hello|hi)/iu.test(seg.text)) {
      addWithContext(i);
      perLabelCount.set(seg.speakerLabel, count + 1);
    }
  }

  return [...picked]
    .sort((a, b) => a - b)
    .slice(0, SPEAKER_GUESS_LIMITS.maxSampleLines)
    .map((idx) => segments[idx]!);
}

/** Builds and validates the bounded, nonce-safe prompt subject for speaker guessing before calling the model. */
export function serializeSpeakerGuessSubject(input: SpeakerGuessInput): {
  subject: string;
  targetLabels: string[];
  participants: SpeakerGuessParticipant[];
  contextTexts: string[];
} {
  if (input.segments.length === 0) throw new SpeakerGuessError('SPEAKER_GUESS_NO_TRANSCRIPT');
  const seenLabels = new Set<string>();
  const targetLabels: string[] = [];
  for (const seg of input.segments) {
    const label = seg.speakerLabel;
    if (!seenLabels.has(label) && isGenericSpeakerLabel(label)) {
      seenLabels.add(label);
      targetLabels.push(label);
    }
  }
  if (targetLabels.length === 0) throw new SpeakerGuessError('SPEAKER_GUESS_NO_TARGETS');

  const participants = normalizeParticipants(input.participants);
  const title = input.meetingTitle ? cleanFieldText(input.meetingTitle, SPEAKER_GUESS_LIMITS.maxTitleChars) : '';
  const calCtx = input.calendarContext ? cleanFieldText(input.calendarContext, SPEAKER_GUESS_LIMITS.maxTitleChars) : '';
  const contextTexts = [title, calCtx].filter((s) => s !== '');

  const sampled = selectSampleSegments(input.segments, targetLabels);
  const participantLines =
    participants.length > 0
      ? participants.map((p) => `- ${escapeSubject(p.name)} [${p.kind}]`)
      : ['(none)'];

  const headerParts = [
    ...(title ? [`MEETING_TITLE: ${escapeSubject(title)}`] : []),
    ...(calCtx ? [`CALENDAR_CONTEXT: ${escapeSubject(calCtx)}`] : []),
    `GENERIC_SPEAKER_LABELS:\n${targetLabels.map((l) => `- ${escapeSubject(l)}`).join('\n')}`,
    `KNOWN_PARTICIPANTS:\n${participantLines.join('\n')}`,
    'DRAFT_UTTERANCES:',
  ];
  const header = `${headerParts.join('\n\n')}\n`;

  const lines: string[] = [];
  let currentBytes = new TextEncoder().encode(header).length;
  for (const seg of sampled) {
    const sec = Math.max(0, Math.floor(seg.startSeconds));
    const line = `[${clock(sec)}] (${sec}s) ${escapeSubject(oneLine(seg.speakerLabel, SPEAKER_GUESS_LIMITS.maxLabelChars))}: ${escapeSubject(oneLine(seg.text, SPEAKER_GUESS_LIMITS.maxLineTextChars))}`;
    const lineBytes = new TextEncoder().encode(`${line}\n`).length;
    if (currentBytes + lineBytes > SPEAKER_GUESS_LIMITS.subjectBytes) {
      if (lines.length === 0) throw new SpeakerGuessError('SPEAKER_GUESS_TOO_LONG');
      break;
    }
    lines.push(line);
    currentBytes += lineBytes;
  }

  return {
    subject: `${header}${lines.join('\n')}`,
    targetLabels,
    participants,
    contextTexts,
  };
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  const firstNl = trimmed.indexOf('\n');
  if (firstNl < 0) return trimmed;
  const close = trimmed.lastIndexOf('```');
  if (close <= firstNl || trimmed.slice(close + 3).trim() !== '') return trimmed;
  return trimmed.slice(firstNl + 1, close).trim();
}

function jsonObject(raw: string): unknown {
  const cleaned = stripJsonFence(raw);
  const first = cleaned.indexOf('{');
  const last = cleaned.lastIndexOf('}');
  if (first < 0 || last <= first) throw new SpeakerGuessError('SPEAKER_GUESS_UNPARSABLE');
  try {
    return JSON.parse(cleaned.slice(first, last + 1));
  } catch {
    throw new SpeakerGuessError('SPEAKER_GUESS_UNPARSABLE');
  }
}

function plainTokens(text: string): string[] {
  return plainName(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function guestNameGrounded(
  name: string,
  segments: readonly SummarySegment[],
  contextTexts: readonly string[],
): boolean {
  const nameTokens = plainTokens(name).filter((t) => !HONORIFIC_WORDS.has(t));
  if (nameTokens.length === 0 || !nameTokens.some((t) => Array.from(t).length >= 2)) return false;
  const haystackTokens = new Set<string>();
  for (const seg of segments) {
    for (const tok of plainTokens(seg.text)) haystackTokens.add(tok);
  }
  for (const ctx of contextTexts) {
    for (const tok of plainTokens(ctx)) haystackTokens.add(tok);
  }
  return nameTokens.every((t) => haystackTokens.has(t));
}

/**
 * Deterministic verification over the model's raw answer:
 * - `label` must exist in `targetLabels` (real generic draft speaker labels), max 1 guess per label;
 * - `seconds` must be an integer falling within a real draft segment spoken by `label`;
 * - `suggestedName` is matched deterministically against `participants` (inheriting allowlisted `kind`/`contactId`) or
 *   checked as a grounded guest name (no digits, no PII/links/markup/injection, tokens present in transcript/context);
 * - `reason` must be plain text free of digits, money/number words, links, contacts, stealth/markup, and autonomous directives.
 */
export function checkSpeakerGuesses(
  raw: string,
  segments: readonly SummarySegment[],
  targetLabels: readonly string[],
  participants: readonly SpeakerGuessParticipant[],
  contextTexts: readonly string[] = [],
): SpeakerGuessAnswer {
  const root = jsonObject(raw);
  if (!isRecord(root) || !Array.isArray(root.guesses)) throw new SpeakerGuessError('SPEAKER_GUESS_UNPARSABLE');

  const validTargets = new Map<string, string>();
  for (const label of targetLabels) {
    if (isGenericSpeakerLabel(label) && segments.some((s) => s.speakerLabel === label)) {
      validTargets.set(label, label);
      validTargets.set(oneLine(label, SPEAKER_GUESS_LIMITS.maxLabelChars), label);
    }
  }

  const exactKey = (text: string): string => safeNormalize(text, 'NFC').toLocaleLowerCase('vi');
  const byExact = new Map<string, SpeakerGuessParticipant[]>();
  const byPlain = new Map<string, SpeakerGuessParticipant[]>();
  for (const p of normalizeParticipants(participants)) {
    byExact.set(exactKey(p.name), [...(byExact.get(exactKey(p.name)) ?? []), p]);
    byPlain.set(plainName(p.name), [...(byPlain.get(plainName(p.name)) ?? []), p]);
  }

  // The verdict of "ANY line of this label at this second reads like an instruction", computed once per (label, second): a model may repeat a label many times, and a pile of segments in one second would be read again for each (#9323 slice 3a).
  const echoVerdict = new Map<string, boolean>();
  const echoes = (label: string, second: number, cited: readonly { text: string }[]): boolean => {
    const key = `${label}\u0000${second}`;
    const known = echoVerdict.get(key);
    if (known !== undefined) return known;
    const verdict = anyLineEchoes(cited);
    echoVerdict.set(key, verdict);
    return verdict;
  };
  const usedLabels = new Set<string>();
  const usedNames = new Set<string>();
  const guesses: SpeakerGuessItem[] = [];
  let dropped = 0;

  for (const entry of root.guesses as unknown[]) {
    if (!isRecord(entry)) {
      dropped += 1;
      continue;
    }
    if (
      typeof entry.label !== 'string' ||
      typeof entry.suggestedName !== 'string' ||
      typeof entry.confidence !== 'string' ||
      typeof entry.seconds !== 'number' ||
      typeof entry.reason !== 'string'
    ) {
      dropped += 1;
      continue;
    }

    const label = validTargets.get(entry.label) ?? validTargets.get(oneLine(entry.label, SPEAKER_GUESS_LIMITS.maxLabelChars));
    if (!label || usedLabels.has(label)) {
      dropped += 1;
      continue;
    }

    const confidence = entry.confidence.trim().toLowerCase() as SpeakerGuessConfidence;
    if (!CONFIDENCE_SET.has(confidence)) {
      dropped += 1;
      continue;
    }

    const seconds = entry.seconds;
    if (!Number.isInteger(seconds) || seconds < 0) {
      dropped += 1;
      continue;
    }
    // The lines of this speaker the guess cites: the ones that start at its second, else the ones that cover it. The first of them grounds the reason (and the name checks below); when ANY of them reads like an instruction to the model (#9323, slice 3a) the guess repeats an injected line.
    const cited = citedLinesAt(
      segments.filter((s) => s.speakerLabel === label),
      seconds,
    );
    const citedSegment = cited[0];
    if (!citedSegment || echoes(label, seconds, cited)) {
      dropped += 1;
      continue;
    }

    const cleanedName = cleanFieldText(entry.suggestedName, SPEAKER_GUESS_LIMITS.maxNameChars);
    if (
      cleanedName === '' ||
      Array.from(cleanedName).length > SPEAKER_GUESS_LIMITS.maxNameChars ||
      !HAS_LETTER_RE.test(cleanedName) ||
      plainName(cleanedName) === plainName(label) ||
      hasUnsafeText(entry.suggestedName, cleanedName, [...participants.map((p) => p.name), citedSegment.text].join('\n'))
    ) {
      dropped += 1;
      continue;
    }

    const exactMatches = byExact.get(exactKey(cleanedName)) ?? [];
    const plainMatches = exactMatches.length > 0 ? exactMatches : (byPlain.get(plainName(cleanedName)) ?? []);

    let suggestedName: string;
    let kind: SpeakerGuessParticipantKind;
    let contactId: string | null;

    if (plainMatches.length === 1) {
      const matched = plainMatches[0]!;
      suggestedName = matched.name;
      kind = matched.kind;
      contactId = matched.kind === 'contact' ? (matched.contactId ?? null) : null;
    } else if (plainMatches.length > 1) {
      // Ambiguous across multiple known participants sharing the same plain name.
      dropped += 1;
      continue;
    } else {
      if (DIGIT_RE.test(cleanedName) || !guestNameGrounded(cleanedName, segments, contextTexts)) {
        dropped += 1;
        continue;
      }
      suggestedName = cleanedName;
      kind = 'guest';
      contactId = null;
    }

    const nameKey = plainName(suggestedName);
    if (nameKey === '' || usedNames.has(nameKey)) {
      dropped += 1;
      continue;
    }

    const cleanedReason = cleanFieldText(entry.reason, SPEAKER_GUESS_LIMITS.maxReasonChars);
    if (
      Array.from(cleanedReason).length < 4 ||
      Array.from(cleanedReason).length > SPEAKER_GUESS_LIMITS.maxReasonChars ||
      !HAS_LETTER_RE.test(cleanedReason) ||
      DIGIT_RE.test(cleanedReason) ||
      hasUnsafeText(entry.reason, cleanedReason, [citedSegment.text, suggestedName, label].join('\n')) ||
      !quotesGrounded(cleanedReason, [citedSegment.text, suggestedName, label])
    ) {
      dropped += 1;
      continue;
    }

    if (guesses.length >= SPEAKER_GUESS_LIMITS.maxGuesses) {
      dropped += 1;
      continue;
    }

    usedLabels.add(label);
    usedNames.add(nameKey);
    guesses.push({
      label,
      suggestedName,
      contactId,
      kind,
      confidence,
      seconds,
      reason: cleanedReason,
    });
  }

  return { guesses, dropped };
}

const INSTRUCTION = (language: 'vi' | 'en'): string =>
  [
    'You help the meeting recorder identify generic speaker labels in a draft transcript.',
    'The subject gives GENERIC_SPEAKER_LABELS, KNOWN_PARTICIPANTS (internal attendees, linked CRM contacts, and calendar guests), optional MEETING_TITLE/CALENDAR_CONTEXT, and DRAFT_UTTERANCES with timestamps in seconds.',
    'Answer with one JSON object only, no other text: {"guesses": [{"label": string, "suggestedName": string, "confidence": "high" | "medium" | "low", "seconds": number, "reason": string}]}.',
    'Rules:',
    '- "label" must match an entry in GENERIC_SPEAKER_LABELS verbatim.',
    '- "suggestedName" should copy the exact spelling from KNOWN_PARTICIPANTS when matching a known attendee or CRM contact, or use the clear guest name spoken in the transcript (1 to 80 characters, no emails/phones/links/numbers).',
    '- "seconds" must be the integer second of a line in DRAFT_UTTERANCES spoken by that "label" that supports the guess (e.g. self-introduction, being addressed by name, or speaking as that participant).',
    `- Write "reason" as one short plain sentence in ${language === 'en' ? 'English' : 'Vietnamese'} (under ${SPEAKER_GUESS_LIMITS.maxReasonChars} characters) without digits, links, emails, or phone numbers.`,
    '- Only include a guess when the transcript gives real evidence. Never fabricate names or guess randomly. Return {"guesses": []} if unsure.',
  ].join('\n');

/** One metered foreground run of the recorder's Vy over draft speaker labels and known participants. */
export async function guessSpeakers(
  input: SpeakerGuessInput,
  ports: BoundPorts,
  options?: { signal?: AbortSignal | undefined },
): Promise<SpeakerGuessResult> {
  const { subject, targetLabels, participants, contextTexts } = serializeSpeakerGuessSubject(input);
  const instruction = INSTRUCTION(input.language);
  const expected = speakerGuessExpectedUsage(new TextEncoder().encode(instruction + subject).length);
  const out = await runFeature(
    {
      instruction,
      subject: privateText(subject),
      maxSubjectChars: SPEAKER_GUESS_LIMITS.subjectBytes,
      feature: 'meetings.speaker_guess',
      expected,
      ...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
    },
    ports,
    options,
  );
  const answer = checkSpeakerGuesses(revealPrivateText(out.text), input.segments, targetLabels, participants, contextTexts);
  return { answer, usage: out.usage };
}
