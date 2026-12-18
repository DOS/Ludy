// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight PDPL-safe per-rep writing style memory for Dy Action Bundles (#9314).
// Stores ONLY compact, non-PII style preferences (salutation, length preference, optional bounded sign-off <= 120 chars,
// and up to 5 closed-vocabulary deterministic style-preference hints derived from edit deltas). NEVER stores customer
// emails, raw conversation text, or customer PII.
import { z } from 'zod';
import { zId } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const REP_STYLE_SALUTATIONS = ['anh_chi', 'ban', 'auto'] as const;
export type RepStyleSalutation = (typeof REP_STYLE_SALUTATIONS)[number];

export const REP_STYLE_LENGTH_PREFS = ['short', 'balanced', 'detailed'] as const;
export type RepStyleLengthPref = (typeof REP_STYLE_LENGTH_PREFS)[number];

export const REP_STYLE_HINTS = [
  'prefer_salutation_anh_chi',
  'prefer_salutation_ban',
  'prefer_shorter_replies',
  'prefer_detailed_replies',
  'prefer_bullet_points',
  'prefer_direct_cta',
  'prefer_warm_closing',
  'prefer_formal_closing',
  'include_sign_off',
  'omit_greeting',
] as const;
export type RepStyleHint = (typeof REP_STYLE_HINTS)[number];

export const REP_STYLE_HINTS_MAX = 5;
export const REP_STYLE_SIGN_OFF_MAX = 120;

export const zRepStyleSalutation = z.enum(REP_STYLE_SALUTATIONS);
export const zRepStyleLengthPref = z.enum(REP_STYLE_LENGTH_PREFS);
export const zRepStyleHint = z.enum(REP_STYLE_HINTS);
export const zRepStyleHints = z.array(zRepStyleHint).max(REP_STYLE_HINTS_MAX);

export const zRepStyleProfile = z.strictObject({
  salutation: zRepStyleSalutation,
  lengthPref: zRepStyleLengthPref,
  defaultSignOff: z.string().max(REP_STYLE_SIGN_OFF_MAX).nullable(),
  styleHints: zRepStyleHints,
  updatedAt: z.iso.datetime().nullable(),
});
export type RepStyleProfile = z.infer<typeof zRepStyleProfile>;

export const DEFAULT_REP_STYLE_PROFILE: RepStyleProfile = {
  salutation: 'auto',
  lengthPref: 'balanced',
  defaultSignOff: null,
  styleHints: [],
  updatedAt: null,
};

export const zRepStyleGetInput = z.strictObject({});
export type RepStyleGetInput = z.infer<typeof zRepStyleGetInput>;

export const zRepStyleSetInput = z.strictObject({
  salutation: zRepStyleSalutation,
  lengthPref: zRepStyleLengthPref,
  defaultSignOff: z
    .string()
    .trim()
    .max(REP_STYLE_SIGN_OFF_MAX)
    .refine(noNul, 'NUL character')
    .nullable()
    .optional(),
  clearHints: z.boolean().optional(),
});
export type RepStyleSetInput = z.infer<typeof zRepStyleSetInput>;

export const zMcpRepStyleGetInput = z.strictObject({
  userId: zId
    .optional()
    .describe('Optional sales rep user id (defaults to consenting grantor); returns non-PII style preferences only.'),
});
export type McpRepStyleGetInput = z.infer<typeof zMcpRepStyleGetInput>;

export const zMcpRepStyleGetOutput = z.strictObject({
  userId: zId,
  salutation: zRepStyleSalutation,
  lengthPref: zRepStyleLengthPref,
  defaultSignOff: z.string().max(REP_STYLE_SIGN_OFF_MAX).nullable(),
  styleHints: zRepStyleHints,
  tainted: z.literal(true),
});
export type McpRepStyleGetOutput = z.infer<typeof zMcpRepStyleGetOutput>;

// Mutually exclusive hint pairs: newer preference replaces its direct opposite.
const OPPOSITE_HINT: Readonly<Partial<Record<RepStyleHint, RepStyleHint>>> = {
  prefer_salutation_anh_chi: 'prefer_salutation_ban',
  prefer_salutation_ban: 'prefer_salutation_anh_chi',
  prefer_shorter_replies: 'prefer_detailed_replies',
  prefer_detailed_replies: 'prefer_shorter_replies',
  prefer_warm_closing: 'prefer_formal_closing',
  prefer_formal_closing: 'prefer_warm_closing',
};

const SALUTATION_ANH_CHI_RE = /(?:^|[\s,(])(?:anh\/chị|anh chị|anh|chị)(?=$|[\s,.:;!?)/])/iu;
const SALUTATION_BAN_RE = /(?:^|[\s,(])bạn(?=$|[\s,.:;!?)/])/iu;
const GREETING_START_RE = /^(?:xin\s+chào|chào|kính\s+gửi|kính\s+chào|em\s+chào|mình\s+chào)(?=$|[\s,.:;!?)/])/iu;
const BULLET_LINE_RE = /^\s*(?:[-•*]|\d+[.)])\s+\S/u;
const FORMAL_CLOSING_RE = /(?:trân\s+trọng|kính\s+chào|kính\s+thư)/iu;
const WARM_CLOSING_RE = /(?:thân\s+mến|chúc\s+anh|chúc\s+chị|chúc\s+bạn|cảm\s+ơn.*nhé|nhé[.!]?$)/iu;
const DIRECT_CTA_RE = /(?:\?|xác\s+nhận|đặt\s+lịch|trao\s+đổi\s+thêm|gọi\s+lại|phản\s+hồi\s+giúp)/iu;

/**
 * Deterministically derives bounded, closed-vocabulary style-preference hints from the structural
 * delta between Dy's original draft body and the rep's edited body. NEVER extracts or copies raw
 * customer text, names, phone numbers, email addresses, or free-form strings.
 */
export function deriveRepStyleHintsFromEdit(originalBody: string, editedBody: string): RepStyleHint[] {
  const orig = originalBody.trim();
  const edit = editedBody.trim();
  if (!orig || !edit || orig === edit) return [];

  const hints: RepStyleHint[] = [];
  const push = (hint: RepStyleHint) => {
    if (!hints.includes(hint) && hints.length < REP_STYLE_HINTS_MAX) hints.push(hint);
  };

  // 1. Salutation preference shift
  const origAnhChi = SALUTATION_ANH_CHI_RE.test(orig);
  const editAnhChi = SALUTATION_ANH_CHI_RE.test(edit);
  const origBan = SALUTATION_BAN_RE.test(orig);
  const editBan = SALUTATION_BAN_RE.test(edit);
  if (editBan && !origBan && !editAnhChi) {
    push('prefer_salutation_ban');
  } else if (editAnhChi && (!origAnhChi || origBan) && !editBan) {
    push('prefer_salutation_anh_chi');
  }

  // 2. Reply length preference shift
  const origLen = Array.from(orig).length;
  const editLen = Array.from(edit).length;
  if (origLen >= 60 && editLen <= Math.floor(origLen * 0.7) && origLen - editLen >= 30) {
    push('prefer_shorter_replies');
  } else if (origLen >= 40 && editLen >= Math.ceil(origLen * 1.35) && editLen - origLen >= 40) {
    push('prefer_detailed_replies');
  }

  // 3. Bullet points preference
  const origLines = orig.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const editLines = edit.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const origBullets = origLines.filter((l) => BULLET_LINE_RE.test(l)).length;
  const editBullets = editLines.filter((l) => BULLET_LINE_RE.test(l)).length;
  if (editBullets >= 2 && origBullets < 2) {
    push('prefer_bullet_points');
  }

  // 4. Greeting omission
  if (GREETING_START_RE.test(orig) && !GREETING_START_RE.test(edit)) {
    push('omit_greeting');
  }

  // 5. Closing tone shift & trailing sign-off detection
  const origTail = origLines.slice(-2).join(' ');
  const editTail = editLines.slice(-2).join(' ');
  const origFormal = FORMAL_CLOSING_RE.test(origTail);
  const editFormal = FORMAL_CLOSING_RE.test(editTail);
  const origWarm = WARM_CLOSING_RE.test(origTail);
  const editWarm = WARM_CLOSING_RE.test(editTail);
  if (editFormal && !origFormal) {
    push('prefer_formal_closing');
  } else if (editWarm && !origWarm) {
    push('prefer_warm_closing');
  }

  if (
    editLines.length >= 2 &&
    FORMAL_CLOSING_RE.test(editLines[editLines.length - 2] ?? '') &&
    !FORMAL_CLOSING_RE.test(editLines[editLines.length - 1] ?? '') &&
    (origLines.length < 2 || !FORMAL_CLOSING_RE.test(origLines[origLines.length - 2] ?? ''))
  ) {
    push('include_sign_off');
  }

  // 6. Direct CTA preference
  if (DIRECT_CTA_RE.test(editTail) && !DIRECT_CTA_RE.test(origTail)) {
    push('prefer_direct_cta');
  }

  return hints.slice(0, REP_STYLE_HINTS_MAX);
}

/** Prepends newest unique hints, drops superseded opposites, and caps at REP_STYLE_HINTS_MAX (5). */
export function mergeRepStyleHints(
  existing: readonly RepStyleHint[],
  incoming: readonly RepStyleHint[],
): RepStyleHint[] {
  const merged: RepStyleHint[] = [];
  const blocked = new Set<RepStyleHint>();
  for (const hint of [...incoming, ...existing]) {
    if (merged.includes(hint) || blocked.has(hint)) continue;
    merged.push(hint);
    const opp = OPPOSITE_HINT[hint];
    if (opp) blocked.add(opp);
    if (merged.length >= REP_STYLE_HINTS_MAX) break;
  }
  return merged;
}
