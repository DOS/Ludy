// SPDX-License-Identifier: AGPL-3.0-only
// The follow-up email after a meeting (L3, issue #2590, plan docs/plan/meetings.md section 11 and 15, ADR-0047; personal note & unpublished draft #4292):
// the recorder of a meeting with a published summary (or, for the recorder alone, an unpublished draft) opens a follow-up draft, picks either the structured minutes layout or
// a personal note prose style (optionally drafted by their own member-scoped Vy under meetings.followup_note), edits it and the recipients, and sends it.
// Every text is cleaned and checked by code on send, and facts are rebuilt from the chosen stage at send time (refusing STALE_FOLLOWUP if the result changed).
import { z } from 'zod';
import { isMailAddress } from './mail-address.ts';
import { MEETING_LANGUAGES, zMeetingLanguage, zMeetingRef } from './meetings.ts';
import { zId } from './schemas.ts';

// Most addresses one send goes to, and most sends (batches) per meeting in a rolling 24 hours, on top of the mail pipeline's own limits.
export const FOLLOWUP_RECIPIENTS_MAX = 20;
/** The most own domains a draft carries: the members' domains of one org, free mail left out (#12169). */
export const FOLLOWUP_INTERNAL_DOMAINS_MAX = 200;
export const FOLLOWUP_SENDS_PER_MEETING_PER_DAY = 3;
// Most distinct addresses one member may mail through follow-up across all their meetings in a rolling 24 hours (#8885): the per-meeting limits above do not stop one member from making more meetings.
export const FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY = 50;
// What a person (or Vy) may write around the facts: a follow-up is not a letter.
export const FOLLOWUP_GREETING_MAX = 200;
export const FOLLOWUP_LEAD_MAX = 600;
export const FOLLOWUP_CLOSING_MAX = 300;
export const FOLLOWUP_SUBJECT_MAX = 200;
export const FOLLOWUP_HINT_MAX = 200;
export const FOLLOWUP_NOTE_MAX = 4000;
// The mail's source (mail_message.source): the follow-up of a meeting, source_id the meeting.
export const FOLLOWUP_MAIL_SOURCE = 'meetings.followup';
/** The notification to the sender of a follow-up mail when a reply asked to stop it (#12178): `detail.outcome` is `applied` (the address is stopped) or `unverified` (a stop was read but could not be applied; add the address by hand). It opens the Inbox thread of the reply. */
export const FOLLOWUP_STOP_KIND = 'meetings.followup_stop';

/**
 * The narrow suppression scopes and the mail sources each one stops (#12178): a row of scope `followup` stops mail of source `meetings.followup` alone. The one place that binds a scope to its sources: the kernel send
 * path (`isSuppressed`, `createMailMessage`) reads it to decide which scopes apply to a mail, and `kernel.mail.reply_stop` reads it for the mails a stop reply may answer. A second per-source opt-out would move to a
 * `source` column on `mail_suppression` rather than add scopes here.
 */
export const SUPPRESSION_SCOPE_SOURCES: Readonly<Record<'followup', readonly string[]>> = { followup: [FOLLOWUP_MAIL_SOURCE] };

/** The narrow suppression scopes that apply to mail of this source (none for any source but the follow-up email). */
export function suppressionScopesForSource(source: string | null): Array<keyof typeof SUPPRESSION_SCOPE_SOURCES> {
  if (source === null) return [];
  return (Object.keys(SUPPRESSION_SCOPE_SOURCES) as Array<keyof typeof SUPPRESSION_SCOPE_SOURCES>).filter((scope) => SUPPRESSION_SCOPE_SOURCES[scope].includes(source));
}
export const FOLLOWUP_MAIL_TEMPLATE = 'meetings.followup';

export const FOLLOWUP_STYLES = ['structured', 'personal_note'] as const;
export type FollowupStyle = (typeof FOLLOWUP_STYLES)[number];
export const FOLLOWUP_STAGES = ['published', 'draft'] as const;
export type FollowupStage = (typeof FOLLOWUP_STAGES)[number];

export type FollowupTextProblem = 'EMPTY' | 'TOO_LONG' | 'FIGURES' | 'LINK' | 'CONTACT';

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isControlCode(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

// Hermes-safe classifier for Unicode Format (Cf), BiDi controls, zero-width chars, Hangul/Braille fillers,
// variation selectors (U+FE00..U+FE0F, U+E0100..U+E01EF), Khmer inherent vowels (U+17B4..U+17B5), and Unicode Tags.
function isStrippedInvisibleCode(code: number): boolean {
  if (code >= 0xe0000 && code <= 0xe007f) return true;
  if (code >= 0xe0100 && code <= 0xe01ef) return true;
  if (code >= 0xfe00 && code <= 0xfe0f) return true;
  if (
    code === 0x00ad ||
    code === 0x034f ||
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x17b4 ||
    code === 0x17b5 ||
    (code >= 0x180b && code <= 0x180f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  ) {
    return true;
  }
  return (
    code === 0x110bd ||
    code === 0x110cd ||
    (code >= 0x13430 && code <= 0x1343f) ||
    (code >= 0x1bca0 && code <= 0x1bca3) ||
    (code >= 0x1d173 && code <= 0x1d17a)
  );
}

// Sorted inclusive [start, end] pairs for Unicode General Category M (Mn, Mc, Me).
const UNICODE_MARK_RANGES: readonly number[] = [
  0x300, 0x36f, 0x483, 0x489, 0x591, 0x5bd, 0x5bf, 0x5bf, 0x5c1, 0x5c2, 0x5c4, 0x5c5, 0x5c7, 0x5c7, 0x610, 0x61a,
  0x64b, 0x65f, 0x670, 0x670, 0x6d6, 0x6dc, 0x6df, 0x6e4, 0x6e7, 0x6e8, 0x6ea, 0x6ed, 0x711, 0x711, 0x730, 0x74a,
  0x7a6, 0x7b0, 0x7eb, 0x7f3, 0x7fd, 0x7fd, 0x816, 0x819, 0x81b, 0x823, 0x825, 0x827, 0x829, 0x82d, 0x859, 0x85b,
  0x897, 0x89f, 0x8ca, 0x8e1, 0x8e3, 0x903, 0x93a, 0x93c, 0x93e, 0x94f, 0x951, 0x957, 0x962, 0x963, 0x981, 0x983,
  0x9bc, 0x9bc, 0x9be, 0x9c4, 0x9c7, 0x9c8, 0x9cb, 0x9cd, 0x9d7, 0x9d7, 0x9e2, 0x9e3, 0x9fe, 0x9fe, 0xa01, 0xa03,
  0xa3c, 0xa3c, 0xa3e, 0xa42, 0xa47, 0xa48, 0xa4b, 0xa4d, 0xa51, 0xa51, 0xa70, 0xa71, 0xa75, 0xa75, 0xa81, 0xa83,
  0xabc, 0xabc, 0xabe, 0xac5, 0xac7, 0xac9, 0xacb, 0xacd, 0xae2, 0xae3, 0xafa, 0xaff, 0xb01, 0xb03, 0xb3c, 0xb3c,
  0xb3e, 0xb44, 0xb47, 0xb48, 0xb4b, 0xb4d, 0xb55, 0xb57, 0xb62, 0xb63, 0xb82, 0xb82, 0xbbe, 0xbc2, 0xbc6, 0xbc8,
  0xbca, 0xbcd, 0xbd7, 0xbd7, 0xc00, 0xc04, 0xc3c, 0xc3c, 0xc3e, 0xc44, 0xc46, 0xc48, 0xc4a, 0xc4d, 0xc55, 0xc56,
  0xc62, 0xc63, 0xc81, 0xc83, 0xcbc, 0xcbc, 0xcbe, 0xcc4, 0xcc6, 0xcc8, 0xcca, 0xccd, 0xcd5, 0xcd6, 0xce2, 0xce3,
  0xcf3, 0xcf3, 0xd00, 0xd03, 0xd3b, 0xd3c, 0xd3e, 0xd44, 0xd46, 0xd48, 0xd4a, 0xd4d, 0xd57, 0xd57, 0xd62, 0xd63,
  0xd81, 0xd83, 0xdca, 0xdca, 0xdcf, 0xdd4, 0xdd6, 0xdd6, 0xdd8, 0xddf, 0xdf2, 0xdf3, 0xe31, 0xe31, 0xe34, 0xe3a,
  0xe47, 0xe4e, 0xeb1, 0xeb1, 0xeb4, 0xebc, 0xec8, 0xece, 0xf18, 0xf19, 0xf35, 0xf35, 0xf37, 0xf37, 0xf39, 0xf39,
  0xf3e, 0xf3f, 0xf71, 0xf84, 0xf86, 0xf87, 0xf8d, 0xf97, 0xf99, 0xfbc, 0xfc6, 0xfc6, 0x102b, 0x103e, 0x1056, 0x1059,
  0x105e, 0x1060, 0x1062, 0x1064, 0x1067, 0x106d, 0x1071, 0x1074, 0x1082, 0x108d, 0x108f, 0x108f, 0x109a, 0x109d, 0x135d, 0x135f,
  0x1712, 0x1715, 0x1732, 0x1734, 0x1752, 0x1753, 0x1772, 0x1773, 0x17b4, 0x17d3, 0x17dd, 0x17dd, 0x180b, 0x180d, 0x180f, 0x180f,
  0x1885, 0x1886, 0x18a9, 0x18a9, 0x1920, 0x192b, 0x1930, 0x193b, 0x1a17, 0x1a1b, 0x1a55, 0x1a5e, 0x1a60, 0x1a7c, 0x1a7f, 0x1a7f,
  0x1ab0, 0x1add, 0x1ae0, 0x1aeb, 0x1b00, 0x1b04, 0x1b34, 0x1b44, 0x1b6b, 0x1b73, 0x1b80, 0x1b82, 0x1ba1, 0x1bad, 0x1be6, 0x1bf3,
  0x1c24, 0x1c37, 0x1cd0, 0x1cd2, 0x1cd4, 0x1ce8, 0x1ced, 0x1ced, 0x1cf4, 0x1cf4, 0x1cf7, 0x1cf9, 0x1dc0, 0x1dff, 0x20d0, 0x20f0,
  0x2cef, 0x2cf1, 0x2d7f, 0x2d7f, 0x2de0, 0x2dff, 0x302a, 0x302f, 0x3099, 0x309a, 0xa66f, 0xa672, 0xa674, 0xa67d, 0xa69e, 0xa69f,
  0xa6f0, 0xa6f1, 0xa802, 0xa802, 0xa806, 0xa806, 0xa80b, 0xa80b, 0xa823, 0xa827, 0xa82c, 0xa82c, 0xa880, 0xa881, 0xa8b4, 0xa8c5,
  0xa8e0, 0xa8f1, 0xa8ff, 0xa8ff, 0xa926, 0xa92d, 0xa947, 0xa953, 0xa980, 0xa983, 0xa9b3, 0xa9c0, 0xa9e5, 0xa9e5, 0xaa29, 0xaa36,
  0xaa43, 0xaa43, 0xaa4c, 0xaa4d, 0xaa7b, 0xaa7d, 0xaab0, 0xaab0, 0xaab2, 0xaab4, 0xaab7, 0xaab8, 0xaabe, 0xaabf, 0xaac1, 0xaac1,
  0xaaeb, 0xaaef, 0xaaf5, 0xaaf6, 0xabe3, 0xabea, 0xabec, 0xabed, 0xfb1e, 0xfb1e, 0xfe00, 0xfe0f, 0xfe20, 0xfe2f, 0x101fd, 0x101fd,
  0x102e0, 0x102e0, 0x10376, 0x1037a, 0x10a01, 0x10a03, 0x10a05, 0x10a06, 0x10a0c, 0x10a0f, 0x10a38, 0x10a3a, 0x10a3f, 0x10a3f, 0x10ae5, 0x10ae6,
  0x10d24, 0x10d27, 0x10d69, 0x10d6d, 0x10eab, 0x10eac, 0x10efa, 0x10eff, 0x10f46, 0x10f50, 0x10f82, 0x10f85, 0x11000, 0x11002, 0x11038, 0x11046,
  0x11070, 0x11070, 0x11073, 0x11074, 0x1107f, 0x11082, 0x110b0, 0x110ba, 0x110c2, 0x110c2, 0x11100, 0x11102, 0x11127, 0x11134, 0x11145, 0x11146,
  0x11173, 0x11173, 0x11180, 0x11182, 0x111b3, 0x111c0, 0x111c9, 0x111cc, 0x111ce, 0x111cf, 0x1122c, 0x11237, 0x1123e, 0x1123e, 0x11241, 0x11241,
  0x112df, 0x112ea, 0x11300, 0x11303, 0x1133b, 0x1133c, 0x1133e, 0x11344, 0x11347, 0x11348, 0x1134b, 0x1134d, 0x11357, 0x11357, 0x11362, 0x11363,
  0x11366, 0x1136c, 0x11370, 0x11374, 0x113b8, 0x113c0, 0x113c2, 0x113c2, 0x113c5, 0x113c5, 0x113c7, 0x113ca, 0x113cc, 0x113d0, 0x113d2, 0x113d2,
  0x113e1, 0x113e2, 0x11435, 0x11446, 0x1145e, 0x1145e, 0x114b0, 0x114c3, 0x115af, 0x115b5, 0x115b8, 0x115c0, 0x115dc, 0x115dd, 0x11630, 0x11640,
  0x116ab, 0x116b7, 0x1171d, 0x1172b, 0x1182c, 0x1183a, 0x11930, 0x11935, 0x11937, 0x11938, 0x1193b, 0x1193e, 0x11940, 0x11940, 0x11942, 0x11943,
  0x119d1, 0x119d7, 0x119da, 0x119e0, 0x119e4, 0x119e4, 0x11a01, 0x11a0a, 0x11a33, 0x11a39, 0x11a3b, 0x11a3e, 0x11a47, 0x11a47, 0x11a51, 0x11a5b,
  0x11a8a, 0x11a99, 0x11b60, 0x11b67, 0x11c2f, 0x11c36, 0x11c38, 0x11c3f, 0x11c92, 0x11ca7, 0x11ca9, 0x11cb6, 0x11d31, 0x11d36, 0x11d3a, 0x11d3a,
  0x11d3c, 0x11d3d, 0x11d3f, 0x11d45, 0x11d47, 0x11d47, 0x11d8a, 0x11d8e, 0x11d90, 0x11d91, 0x11d93, 0x11d97, 0x11ef3, 0x11ef6, 0x11f00, 0x11f01,
  0x11f03, 0x11f03, 0x11f34, 0x11f3a, 0x11f3e, 0x11f42, 0x11f5a, 0x11f5a, 0x13440, 0x13440, 0x13447, 0x13455, 0x1611e, 0x1612f, 0x16af0, 0x16af4,
  0x16b30, 0x16b36, 0x16f4f, 0x16f4f, 0x16f51, 0x16f87, 0x16f8f, 0x16f92, 0x16fe4, 0x16fe4, 0x16ff0, 0x16ff1, 0x1bc9d, 0x1bc9e, 0x1cf00, 0x1cf2d,
  0x1cf30, 0x1cf46, 0x1d165, 0x1d169, 0x1d16d, 0x1d172, 0x1d17b, 0x1d182, 0x1d185, 0x1d18b, 0x1d1aa, 0x1d1ad, 0x1d242, 0x1d244, 0x1da00, 0x1da36,
  0x1da3b, 0x1da6c, 0x1da75, 0x1da75, 0x1da84, 0x1da84, 0x1da9b, 0x1da9f, 0x1daa1, 0x1daaf, 0x1e000, 0x1e006, 0x1e008, 0x1e018, 0x1e01b, 0x1e021,
  0x1e023, 0x1e024, 0x1e026, 0x1e02a, 0x1e08f, 0x1e08f, 0x1e130, 0x1e136, 0x1e2ae, 0x1e2ae, 0x1e2ec, 0x1e2ef, 0x1e4ec, 0x1e4ef, 0x1e5ee, 0x1e5ef,
  0x1e6e3, 0x1e6e3, 0x1e6e6, 0x1e6e6, 0x1e6ee, 0x1e6ef, 0x1e6f5, 0x1e6f5, 0x1e8d0, 0x1e8d6, 0x1e944, 0x1e94a, 0xe0100, 0xe01ef,
];

// Sorted inclusive [start, end] pairs for caseless Unicode General Category L code points (where toLowerCase() === toUpperCase()).
const UNICODE_CASELESS_LETTER_RANGES: readonly number[] = [
  0xaa, 0xaa, 0xba, 0xba, 0x138, 0x138, 0x18d, 0x18d, 0x1aa, 0x1ab, 0x1ba, 0x1bb, 0x1be, 0x1be, 0x1c0, 0x1c3,
  0x221, 0x221, 0x234, 0x239, 0x255, 0x255, 0x258, 0x258, 0x25a, 0x25a, 0x25d, 0x25f, 0x262, 0x262, 0x267, 0x267,
  0x26d, 0x26e, 0x270, 0x270, 0x273, 0x274, 0x276, 0x27c, 0x27e, 0x27f, 0x281, 0x281, 0x284, 0x286, 0x28d, 0x291,
  0x293, 0x29c, 0x29f, 0x2c1, 0x2c6, 0x2d1, 0x2e0, 0x2e4, 0x2ec, 0x2ec, 0x2ee, 0x2ee, 0x374, 0x374, 0x37a, 0x37a,
  0x3d2, 0x3d4, 0x3fc, 0x3fc, 0x559, 0x559, 0x560, 0x560, 0x588, 0x588, 0x5d0, 0x5ea, 0x5ef, 0x5f2, 0x620, 0x64a,
  0x66e, 0x66f, 0x671, 0x6d3, 0x6d5, 0x6d5, 0x6e5, 0x6e6, 0x6ee, 0x6ef, 0x6fa, 0x6fc, 0x6ff, 0x6ff, 0x710, 0x710,
  0x712, 0x72f, 0x74d, 0x7a5, 0x7b1, 0x7b1, 0x7ca, 0x7ea, 0x7f4, 0x7f5, 0x7fa, 0x7fa, 0x800, 0x815, 0x81a, 0x81a,
  0x824, 0x824, 0x828, 0x828, 0x840, 0x858, 0x860, 0x86a, 0x870, 0x887, 0x889, 0x88f, 0x8a0, 0x8c9, 0x904, 0x939,
  0x93d, 0x93d, 0x950, 0x950, 0x958, 0x961, 0x971, 0x980, 0x985, 0x98c, 0x98f, 0x990, 0x993, 0x9a8, 0x9aa, 0x9b0,
  0x9b2, 0x9b2, 0x9b6, 0x9b9, 0x9bd, 0x9bd, 0x9ce, 0x9ce, 0x9dc, 0x9dd, 0x9df, 0x9e1, 0x9f0, 0x9f1, 0x9fc, 0x9fc,
  0xa05, 0xa0a, 0xa0f, 0xa10, 0xa13, 0xa28, 0xa2a, 0xa30, 0xa32, 0xa33, 0xa35, 0xa36, 0xa38, 0xa39, 0xa59, 0xa5c,
  0xa5e, 0xa5e, 0xa72, 0xa74, 0xa85, 0xa8d, 0xa8f, 0xa91, 0xa93, 0xaa8, 0xaaa, 0xab0, 0xab2, 0xab3, 0xab5, 0xab9,
  0xabd, 0xabd, 0xad0, 0xad0, 0xae0, 0xae1, 0xaf9, 0xaf9, 0xb05, 0xb0c, 0xb0f, 0xb10, 0xb13, 0xb28, 0xb2a, 0xb30,
  0xb32, 0xb33, 0xb35, 0xb39, 0xb3d, 0xb3d, 0xb5c, 0xb5d, 0xb5f, 0xb61, 0xb71, 0xb71, 0xb83, 0xb83, 0xb85, 0xb8a,
  0xb8e, 0xb90, 0xb92, 0xb95, 0xb99, 0xb9a, 0xb9c, 0xb9c, 0xb9e, 0xb9f, 0xba3, 0xba4, 0xba8, 0xbaa, 0xbae, 0xbb9,
  0xbd0, 0xbd0, 0xc05, 0xc0c, 0xc0e, 0xc10, 0xc12, 0xc28, 0xc2a, 0xc39, 0xc3d, 0xc3d, 0xc58, 0xc5a, 0xc5c, 0xc5d,
  0xc60, 0xc61, 0xc80, 0xc80, 0xc85, 0xc8c, 0xc8e, 0xc90, 0xc92, 0xca8, 0xcaa, 0xcb3, 0xcb5, 0xcb9, 0xcbd, 0xcbd,
  0xcdc, 0xcde, 0xce0, 0xce1, 0xcf1, 0xcf2, 0xd04, 0xd0c, 0xd0e, 0xd10, 0xd12, 0xd3a, 0xd3d, 0xd3d, 0xd4e, 0xd4e,
  0xd54, 0xd56, 0xd5f, 0xd61, 0xd7a, 0xd7f, 0xd85, 0xd96, 0xd9a, 0xdb1, 0xdb3, 0xdbb, 0xdbd, 0xdbd, 0xdc0, 0xdc6,
  0xe01, 0xe30, 0xe32, 0xe33, 0xe40, 0xe46, 0xe81, 0xe82, 0xe84, 0xe84, 0xe86, 0xe8a, 0xe8c, 0xea3, 0xea5, 0xea5,
  0xea7, 0xeb0, 0xeb2, 0xeb3, 0xebd, 0xebd, 0xec0, 0xec4, 0xec6, 0xec6, 0xedc, 0xedf, 0xf00, 0xf00, 0xf40, 0xf47,
  0xf49, 0xf6c, 0xf88, 0xf8c, 0x1000, 0x102a, 0x103f, 0x103f, 0x1050, 0x1055, 0x105a, 0x105d, 0x1061, 0x1061, 0x1065, 0x1066,
  0x106e, 0x1070, 0x1075, 0x1081, 0x108e, 0x108e, 0x10fc, 0x10fc, 0x1100, 0x1248, 0x124a, 0x124d, 0x1250, 0x1256, 0x1258, 0x1258,
  0x125a, 0x125d, 0x1260, 0x1288, 0x128a, 0x128d, 0x1290, 0x12b0, 0x12b2, 0x12b5, 0x12b8, 0x12be, 0x12c0, 0x12c0, 0x12c2, 0x12c5,
  0x12c8, 0x12d6, 0x12d8, 0x1310, 0x1312, 0x1315, 0x1318, 0x135a, 0x1380, 0x138f, 0x1401, 0x166c, 0x166f, 0x167f, 0x1681, 0x169a,
  0x16a0, 0x16ea, 0x16f1, 0x16f8, 0x1700, 0x1711, 0x171f, 0x1731, 0x1740, 0x1751, 0x1760, 0x176c, 0x176e, 0x1770, 0x1780, 0x17b3,
  0x17d7, 0x17d7, 0x17dc, 0x17dc, 0x1820, 0x1878, 0x1880, 0x1884, 0x1887, 0x18a8, 0x18aa, 0x18aa, 0x18b0, 0x18f5, 0x1900, 0x191e,
  0x1950, 0x196d, 0x1970, 0x1974, 0x1980, 0x19ab, 0x19b0, 0x19c9, 0x1a00, 0x1a16, 0x1a20, 0x1a54, 0x1aa7, 0x1aa7, 0x1b05, 0x1b33,
  0x1b45, 0x1b4c, 0x1b83, 0x1ba0, 0x1bae, 0x1baf, 0x1bba, 0x1be5, 0x1c00, 0x1c23, 0x1c4d, 0x1c4f, 0x1c5a, 0x1c7d, 0x1ce9, 0x1cec,
  0x1cee, 0x1cf3, 0x1cf5, 0x1cf6, 0x1cfa, 0x1cfa, 0x1d00, 0x1d78, 0x1d7a, 0x1d7c, 0x1d7e, 0x1d8d, 0x1d8f, 0x1dbf, 0x1e9c, 0x1e9d,
  0x1e9f, 0x1e9f, 0x2071, 0x2071, 0x207f, 0x207f, 0x2090, 0x209c, 0x2102, 0x2102, 0x2107, 0x2107, 0x210a, 0x2113, 0x2115, 0x2115,
  0x2119, 0x211d, 0x2124, 0x2124, 0x2128, 0x2128, 0x212c, 0x212d, 0x212f, 0x2131, 0x2133, 0x2139, 0x213c, 0x213f, 0x2145, 0x2149,
  0x2c71, 0x2c71, 0x2c74, 0x2c74, 0x2c77, 0x2c7d, 0x2ce4, 0x2ce4, 0x2d30, 0x2d67, 0x2d6f, 0x2d6f, 0x2d80, 0x2d96, 0x2da0, 0x2da6,
  0x2da8, 0x2dae, 0x2db0, 0x2db6, 0x2db8, 0x2dbe, 0x2dc0, 0x2dc6, 0x2dc8, 0x2dce, 0x2dd0, 0x2dd6, 0x2dd8, 0x2dde, 0x2e2f, 0x2e2f,
  0x3005, 0x3006, 0x3031, 0x3035, 0x303b, 0x303c, 0x3041, 0x3096, 0x309d, 0x309f, 0x30a1, 0x30fa, 0x30fc, 0x30ff, 0x3105, 0x312f,
  0x3131, 0x318e, 0x31a0, 0x31bf, 0x31f0, 0x31ff, 0x3400, 0x4dbf, 0x4e00, 0xa48c, 0xa4d0, 0xa4fd, 0xa500, 0xa60c, 0xa610, 0xa61f,
  0xa62a, 0xa62b, 0xa66e, 0xa66e, 0xa67f, 0xa67f, 0xa69c, 0xa69d, 0xa6a0, 0xa6e5, 0xa717, 0xa71f, 0xa730, 0xa731, 0xa770, 0xa778,
  0xa788, 0xa788, 0xa78e, 0xa78f, 0xa795, 0xa795, 0xa7af, 0xa7af, 0xa7f1, 0xa7f4, 0xa7f7, 0xa801, 0xa803, 0xa805, 0xa807, 0xa80a,
  0xa80c, 0xa822, 0xa840, 0xa873, 0xa882, 0xa8b3, 0xa8f2, 0xa8f7, 0xa8fb, 0xa8fb, 0xa8fd, 0xa8fe, 0xa90a, 0xa925, 0xa930, 0xa946,
  0xa960, 0xa97c, 0xa984, 0xa9b2, 0xa9cf, 0xa9cf, 0xa9e0, 0xa9e4, 0xa9e6, 0xa9ef, 0xa9fa, 0xa9fe, 0xaa00, 0xaa28, 0xaa40, 0xaa42,
  0xaa44, 0xaa4b, 0xaa60, 0xaa76, 0xaa7a, 0xaa7a, 0xaa7e, 0xaaaf, 0xaab1, 0xaab1, 0xaab5, 0xaab6, 0xaab9, 0xaabd, 0xaac0, 0xaac0,
  0xaac2, 0xaac2, 0xaadb, 0xaadd, 0xaae0, 0xaaea, 0xaaf2, 0xaaf4, 0xab01, 0xab06, 0xab09, 0xab0e, 0xab11, 0xab16, 0xab20, 0xab26,
  0xab28, 0xab2e, 0xab30, 0xab52, 0xab54, 0xab5a, 0xab5c, 0xab69, 0xabc0, 0xabe2, 0xac00, 0xd7a3, 0xd7b0, 0xd7c6, 0xd7cb, 0xd7fb,
  0xf900, 0xfa6d, 0xfa70, 0xfad9, 0xfb1d, 0xfb1d, 0xfb1f, 0xfb28, 0xfb2a, 0xfb36, 0xfb38, 0xfb3c, 0xfb3e, 0xfb3e, 0xfb40, 0xfb41,
  0xfb43, 0xfb44, 0xfb46, 0xfbb1, 0xfbd3, 0xfd3d, 0xfd50, 0xfd8f, 0xfd92, 0xfdc7, 0xfdf0, 0xfdfb, 0xfe70, 0xfe74, 0xfe76, 0xfefc,
  0xff66, 0xffbe, 0xffc2, 0xffc7, 0xffca, 0xffcf, 0xffd2, 0xffd7, 0xffda, 0xffdc, 0x10000, 0x1000b, 0x1000d, 0x10026, 0x10028, 0x1003a,
  0x1003c, 0x1003d, 0x1003f, 0x1004d, 0x10050, 0x1005d, 0x10080, 0x100fa, 0x10280, 0x1029c, 0x102a0, 0x102d0, 0x10300, 0x1031f, 0x1032d, 0x10340,
  0x10342, 0x10349, 0x10350, 0x10375, 0x10380, 0x1039d, 0x103a0, 0x103c3, 0x103c8, 0x103cf, 0x10450, 0x1049d, 0x10500, 0x10527, 0x10530, 0x10563,
  0x105c0, 0x105f3, 0x10600, 0x10736, 0x10740, 0x10755, 0x10760, 0x10767, 0x10780, 0x10785, 0x10787, 0x107b0, 0x107b2, 0x107ba, 0x10800, 0x10805,
  0x10808, 0x10808, 0x1080a, 0x10835, 0x10837, 0x10838, 0x1083c, 0x1083c, 0x1083f, 0x10855, 0x10860, 0x10876, 0x10880, 0x1089e, 0x108e0, 0x108f2,
  0x108f4, 0x108f5, 0x10900, 0x10915, 0x10920, 0x10939, 0x10940, 0x10959, 0x10980, 0x109b7, 0x109be, 0x109bf, 0x10a00, 0x10a00, 0x10a10, 0x10a13,
  0x10a15, 0x10a17, 0x10a19, 0x10a35, 0x10a60, 0x10a7c, 0x10a80, 0x10a9c, 0x10ac0, 0x10ac7, 0x10ac9, 0x10ae4, 0x10b00, 0x10b35, 0x10b40, 0x10b55,
  0x10b60, 0x10b72, 0x10b80, 0x10b91, 0x10c00, 0x10c48, 0x10d00, 0x10d23, 0x10d4a, 0x10d4f, 0x10d6f, 0x10d6f, 0x10e80, 0x10ea9, 0x10eb0, 0x10eb1,
  0x10ec2, 0x10ec7, 0x10f00, 0x10f1c, 0x10f27, 0x10f27, 0x10f30, 0x10f45, 0x10f70, 0x10f81, 0x10fb0, 0x10fc4, 0x10fe0, 0x10ff6, 0x11003, 0x11037,
  0x11071, 0x11072, 0x11075, 0x11075, 0x11083, 0x110af, 0x110d0, 0x110e8, 0x11103, 0x11126, 0x11144, 0x11144, 0x11147, 0x11147, 0x11150, 0x11172,
  0x11176, 0x11176, 0x11183, 0x111b2, 0x111c1, 0x111c4, 0x111da, 0x111da, 0x111dc, 0x111dc, 0x11200, 0x11211, 0x11213, 0x1122b, 0x1123f, 0x11240,
  0x11280, 0x11286, 0x11288, 0x11288, 0x1128a, 0x1128d, 0x1128f, 0x1129d, 0x1129f, 0x112a8, 0x112b0, 0x112de, 0x11305, 0x1130c, 0x1130f, 0x11310,
  0x11313, 0x11328, 0x1132a, 0x11330, 0x11332, 0x11333, 0x11335, 0x11339, 0x1133d, 0x1133d, 0x11350, 0x11350, 0x1135d, 0x11361, 0x11380, 0x11389,
  0x1138b, 0x1138b, 0x1138e, 0x1138e, 0x11390, 0x113b5, 0x113b7, 0x113b7, 0x113d1, 0x113d1, 0x113d3, 0x113d3, 0x11400, 0x11434, 0x11447, 0x1144a,
  0x1145f, 0x11461, 0x11480, 0x114af, 0x114c4, 0x114c5, 0x114c7, 0x114c7, 0x11580, 0x115ae, 0x115d8, 0x115db, 0x11600, 0x1162f, 0x11644, 0x11644,
  0x11680, 0x116aa, 0x116b8, 0x116b8, 0x11700, 0x1171a, 0x11740, 0x11746, 0x11800, 0x1182b, 0x118ff, 0x11906, 0x11909, 0x11909, 0x1190c, 0x11913,
  0x11915, 0x11916, 0x11918, 0x1192f, 0x1193f, 0x1193f, 0x11941, 0x11941, 0x119a0, 0x119a7, 0x119aa, 0x119d0, 0x119e1, 0x119e1, 0x119e3, 0x119e3,
  0x11a00, 0x11a00, 0x11a0b, 0x11a32, 0x11a3a, 0x11a3a, 0x11a50, 0x11a50, 0x11a5c, 0x11a89, 0x11a9d, 0x11a9d, 0x11ab0, 0x11af8, 0x11bc0, 0x11be0,
  0x11c00, 0x11c08, 0x11c0a, 0x11c2e, 0x11c40, 0x11c40, 0x11c72, 0x11c8f, 0x11d00, 0x11d06, 0x11d08, 0x11d09, 0x11d0b, 0x11d30, 0x11d46, 0x11d46,
  0x11d60, 0x11d65, 0x11d67, 0x11d68, 0x11d6a, 0x11d89, 0x11d98, 0x11d98, 0x11db0, 0x11ddb, 0x11ee0, 0x11ef2, 0x11f02, 0x11f02, 0x11f04, 0x11f10,
  0x11f12, 0x11f33, 0x11fb0, 0x11fb0, 0x12000, 0x12399, 0x12480, 0x12543, 0x12f90, 0x12ff0, 0x13000, 0x1342f, 0x13441, 0x13446, 0x13460, 0x143fa,
  0x14400, 0x14646, 0x16100, 0x1611d, 0x16800, 0x16a38, 0x16a40, 0x16a5e, 0x16a70, 0x16abe, 0x16ad0, 0x16aed, 0x16b00, 0x16b2f, 0x16b40, 0x16b43,
  0x16b63, 0x16b77, 0x16b7d, 0x16b8f, 0x16d40, 0x16d6c, 0x16f00, 0x16f4a, 0x16f50, 0x16f50, 0x16f93, 0x16f9f, 0x16fe0, 0x16fe1, 0x16fe3, 0x16fe3,
  0x16ff2, 0x16ff3, 0x17000, 0x18cd5, 0x18cff, 0x18d1e, 0x18d80, 0x18df2, 0x1aff0, 0x1aff3, 0x1aff5, 0x1affb, 0x1affd, 0x1affe, 0x1b000, 0x1b122,
  0x1b132, 0x1b132, 0x1b150, 0x1b152, 0x1b155, 0x1b155, 0x1b164, 0x1b167, 0x1b170, 0x1b2fb, 0x1bc00, 0x1bc6a, 0x1bc70, 0x1bc7c, 0x1bc80, 0x1bc88,
  0x1bc90, 0x1bc99, 0x1d400, 0x1d454, 0x1d456, 0x1d49c, 0x1d49e, 0x1d49f, 0x1d4a2, 0x1d4a2, 0x1d4a5, 0x1d4a6, 0x1d4a9, 0x1d4ac, 0x1d4ae, 0x1d4b9,
  0x1d4bb, 0x1d4bb, 0x1d4bd, 0x1d4c3, 0x1d4c5, 0x1d505, 0x1d507, 0x1d50a, 0x1d50d, 0x1d514, 0x1d516, 0x1d51c, 0x1d51e, 0x1d539, 0x1d53b, 0x1d53e,
  0x1d540, 0x1d544, 0x1d546, 0x1d546, 0x1d54a, 0x1d550, 0x1d552, 0x1d6a5, 0x1d6a8, 0x1d6c0, 0x1d6c2, 0x1d6da, 0x1d6dc, 0x1d6fa, 0x1d6fc, 0x1d714,
  0x1d716, 0x1d734, 0x1d736, 0x1d74e, 0x1d750, 0x1d76e, 0x1d770, 0x1d788, 0x1d78a, 0x1d7a8, 0x1d7aa, 0x1d7c2, 0x1d7c4, 0x1d7cb, 0x1df00, 0x1df1e,
  0x1df25, 0x1df2a, 0x1e030, 0x1e06d, 0x1e100, 0x1e12c, 0x1e137, 0x1e13d, 0x1e14e, 0x1e14e, 0x1e290, 0x1e2ad, 0x1e2c0, 0x1e2eb, 0x1e4d0, 0x1e4eb,
  0x1e5d0, 0x1e5ed, 0x1e5f0, 0x1e5f0, 0x1e6c0, 0x1e6de, 0x1e6e0, 0x1e6e2, 0x1e6e4, 0x1e6e5, 0x1e6e7, 0x1e6ed, 0x1e6f0, 0x1e6f4, 0x1e6fe, 0x1e6ff,
  0x1e7e0, 0x1e7e6, 0x1e7e8, 0x1e7eb, 0x1e7ed, 0x1e7ee, 0x1e7f0, 0x1e7fe, 0x1e800, 0x1e8c4, 0x1e94b, 0x1e94b, 0x1ee00, 0x1ee03, 0x1ee05, 0x1ee1f,
  0x1ee21, 0x1ee22, 0x1ee24, 0x1ee24, 0x1ee27, 0x1ee27, 0x1ee29, 0x1ee32, 0x1ee34, 0x1ee37, 0x1ee39, 0x1ee39, 0x1ee3b, 0x1ee3b, 0x1ee42, 0x1ee42,
  0x1ee47, 0x1ee47, 0x1ee49, 0x1ee49, 0x1ee4b, 0x1ee4b, 0x1ee4d, 0x1ee4f, 0x1ee51, 0x1ee52, 0x1ee54, 0x1ee54, 0x1ee57, 0x1ee57, 0x1ee59, 0x1ee59,
  0x1ee5b, 0x1ee5b, 0x1ee5d, 0x1ee5d, 0x1ee5f, 0x1ee5f, 0x1ee61, 0x1ee62, 0x1ee64, 0x1ee64, 0x1ee67, 0x1ee6a, 0x1ee6c, 0x1ee72, 0x1ee74, 0x1ee77,
  0x1ee79, 0x1ee7c, 0x1ee7e, 0x1ee7e, 0x1ee80, 0x1ee89, 0x1ee8b, 0x1ee9b, 0x1eea1, 0x1eea3, 0x1eea5, 0x1eea9, 0x1eeab, 0x1eebb, 0x20000, 0x2a6df,
  0x2a700, 0x2b81d, 0x2b820, 0x2cead, 0x2ceb0, 0x2ebe0, 0x2ebf0, 0x2ee5d, 0x2f800, 0x2fa1d, 0x30000, 0x3134a, 0x31350, 0x33479,
];

function isCombiningMarkCode(code: number): boolean {
  if (code < 0x300) return false;
  return isInRanges(code, UNICODE_MARK_RANGES);
}

// Sorted inclusive [start, end] pairs for non-ASCII Unicode General Category N (Nd, Nl, No).
const UNICODE_NUMBER_RANGES: readonly number[] = [
  0xb2, 0xb3, 0xb9, 0xb9, 0xbc, 0xbe, 0x660, 0x669, 0x6f0, 0x6f9, 0x7c0, 0x7c9, 0x966, 0x96f, 0x9e6, 0x9ef,
  0x9f4, 0x9f9, 0xa66, 0xa6f, 0xae6, 0xaef, 0xb66, 0xb6f, 0xb72, 0xb77, 0xbe6, 0xbf2, 0xc66, 0xc6f, 0xc78, 0xc7e,
  0xce6, 0xcef, 0xd58, 0xd5e, 0xd66, 0xd78, 0xde6, 0xdef, 0xe50, 0xe59, 0xed0, 0xed9, 0xf20, 0xf33, 0x1040, 0x1049,
  0x1090, 0x1099, 0x1369, 0x137c, 0x16ee, 0x16f0, 0x17e0, 0x17e9, 0x17f0, 0x17f9, 0x1810, 0x1819, 0x1946, 0x194f, 0x19d0, 0x19da,
  0x1a80, 0x1a89, 0x1a90, 0x1a99, 0x1b50, 0x1b59, 0x1bb0, 0x1bb9, 0x1c40, 0x1c49, 0x1c50, 0x1c59, 0x2070, 0x2070, 0x2074, 0x2079,
  0x2080, 0x2089, 0x2150, 0x2182, 0x2185, 0x2189, 0x2460, 0x249b, 0x24ea, 0x24ff, 0x2776, 0x2793, 0x2cfd, 0x2cfd, 0x3007, 0x3007,
  0x3021, 0x3029, 0x3038, 0x303a, 0x3192, 0x3195, 0x3220, 0x3229, 0x3248, 0x324f, 0x3251, 0x325f, 0x3280, 0x3289, 0x32b1, 0x32bf,
  0xa620, 0xa629, 0xa6e6, 0xa6ef, 0xa830, 0xa835, 0xa8d0, 0xa8d9, 0xa900, 0xa909, 0xa9d0, 0xa9d9, 0xa9f0, 0xa9f9, 0xaa50, 0xaa59,
  0xabf0, 0xabf9, 0xff10, 0xff19, 0x10107, 0x10133, 0x10140, 0x10178, 0x1018a, 0x1018b, 0x102e1, 0x102fb, 0x10320, 0x10323, 0x10341, 0x10341,
  0x1034a, 0x1034a, 0x103d1, 0x103d5, 0x104a0, 0x104a9, 0x10858, 0x1085f, 0x10879, 0x1087f, 0x108a7, 0x108af, 0x108fb, 0x108ff, 0x10916, 0x1091b,
  0x109bc, 0x109bd, 0x109c0, 0x109cf, 0x109d2, 0x109ff, 0x10a40, 0x10a48, 0x10a7d, 0x10a7e, 0x10a9d, 0x10a9f, 0x10aeb, 0x10aef, 0x10b58, 0x10b5f,
  0x10b78, 0x10b7f, 0x10ba9, 0x10baf, 0x10cfa, 0x10cff, 0x10d30, 0x10d39, 0x10d40, 0x10d49, 0x10e60, 0x10e7e, 0x10f1d, 0x10f26, 0x10f51, 0x10f54,
  0x10fc5, 0x10fcb, 0x11052, 0x1106f, 0x110f0, 0x110f9, 0x11136, 0x1113f, 0x111d0, 0x111d9, 0x111e1, 0x111f4, 0x112f0, 0x112f9, 0x11450, 0x11459,
  0x114d0, 0x114d9, 0x11650, 0x11659, 0x116c0, 0x116c9, 0x116d0, 0x116e3, 0x11730, 0x1173b, 0x118e0, 0x118f2, 0x11950, 0x11959, 0x11bf0, 0x11bf9,
  0x11c50, 0x11c6c, 0x11d50, 0x11d59, 0x11da0, 0x11da9, 0x11de0, 0x11de9, 0x11f50, 0x11f59, 0x11fc0, 0x11fd4, 0x12400, 0x1246e, 0x16130, 0x16139,
  0x16a60, 0x16a69, 0x16ac0, 0x16ac9, 0x16b50, 0x16b59, 0x16b5b, 0x16b61, 0x16d70, 0x16d79, 0x16e80, 0x16e96, 0x16ff4, 0x16ff6, 0x1ccf0, 0x1ccf9,
  0x1d2c0, 0x1d2d3, 0x1d2e0, 0x1d2f3, 0x1d360, 0x1d378, 0x1d7ce, 0x1d7ff, 0x1e140, 0x1e149, 0x1e2f0, 0x1e2f9, 0x1e4f0, 0x1e4f9, 0x1e5f1, 0x1e5fa,
  0x1e8c7, 0x1e8cf, 0x1e950, 0x1e959, 0x1ec71, 0x1ecab, 0x1ecad, 0x1ecaf, 0x1ecb1, 0x1ecb4, 0x1ed01, 0x1ed2d, 0x1ed2f, 0x1ed3d, 0x1f100, 0x1f10c,
  0x1fbf0, 0x1fbf9,
];

function isInRanges(cp: number, ranges: readonly number[]): boolean {
  let lo = 0;
  let hi = (ranges.length >>> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const start = ranges[mid * 2] as number;
    const end = ranges[mid * 2 + 1] as number;
    if (cp < start) {
      hi = mid - 1;
    } else if (cp > end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function isUnicodeNumber(cp: number): boolean {
  if (isAsciiDigit(cp)) return true;
  if (cp < 0x80) return false;
  return isInRanges(cp, UNICODE_NUMBER_RANGES);
}

function hasUnicodeNumber(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (isAsciiDigit(unit)) return true;
    if (unit < 0x80) continue;
    let cp = unit;
    if (isHighSurrogate(unit) && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (isLowSurrogate(low)) {
        cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (isUnicodeNumber(cp)) return true;
  }
  return false;
}

// Hermes-safe Unicode letter classifier (ASCII fast path, cased Unicode letters excluding non-L symbols/numerals/marks, and complete caseless L range table).
function isLetterChar(ch: string, code: number): boolean {
  if ((code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a)) return true;
  if (code < 0x80) return false;
  if (code === 0x0345 || (code >= 0x2160 && code <= 0x217f) || (code >= 0x24b6 && code <= 0x24e9)) return false;
  if (ch.toLowerCase() !== ch.toUpperCase()) return true;
  return isInRanges(code, UNICODE_CASELESS_LETTER_RANGES);
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function codePointBefore(text: string, index: number): { cp: number; ch: string; size: number } | null {
  if (index <= 0) return null;
  const last = text.charCodeAt(index - 1);
  if (isLowSurrogate(last) && index >= 2) {
    const prev = text.charCodeAt(index - 2);
    if (isHighSurrogate(prev)) {
      const cp = ((prev - 0xd800) << 10) + (last - 0xdc00) + 0x10000;
      return { cp, ch: text.slice(index - 2, index), size: 2 };
    }
  }
  return { cp: last, ch: text[index - 1] as string, size: 1 };
}

function codePointAtPos(text: string, index: number): { cp: number; ch: string; size: number } | null {
  if (index < 0 || index >= text.length) return null;
  const first = text.charCodeAt(index);
  if (isHighSurrogate(first) && index + 1 < text.length) {
    const next = text.charCodeAt(index + 1);
    if (isLowSurrogate(next)) {
      const cp = ((first - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
      return { cp, ch: text.slice(index, index + 2), size: 2 };
    }
  }
  return { cp: first, ch: text[index] as string, size: 1 };
}

function isLetterBefore(text: string, index: number): boolean {
  const prev = codePointBefore(text, index);
  return prev !== null && isLetterChar(prev.ch, prev.cp);
}

function isLetterAfter(text: string, index: number): boolean {
  const next = codePointAtPos(text, index);
  return next !== null && isLetterChar(next.ch, next.cp);
}

function stripLoneSurrogatesAndInvisibles(text: string): string {
  let out = '';
  let chunkStart = 0;
  let dirty = false;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0x20 && unit <= 0x7e) continue;
    if (isHighSurrogate(unit)) {
      if (i + 1 < text.length) {
        const low = text.charCodeAt(i + 1);
        if (isLowSurrogate(low)) {
          const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
          if (isStrippedInvisibleCode(cp)) {
            dirty = true;
            out += text.slice(chunkStart, i);
            chunkStart = i + 2;
          }
          i += 1;
          continue;
        }
      }
      dirty = true;
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (isLowSurrogate(unit) || isStrippedInvisibleCode(unit)) {
      dirty = true;
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (!dirty) return text;
  return out + text.slice(chunkStart);
}

function normalizeControlsAndLineBreaks(text: string): string {
  let out = '';
  let chunkStart = 0;
  let dirty = false;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0x20 && unit <= 0x7e) continue;
    if (isHighSurrogate(unit)) {
      if (i + 1 < text.length) {
        const low = text.charCodeAt(i + 1);
        if (isLowSurrogate(low)) {
          const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
          if (isStrippedInvisibleCode(cp)) {
            dirty = true;
            out += text.slice(chunkStart, i);
            chunkStart = i + 2;
          }
          i += 1;
          continue;
        }
      }
      dirty = true;
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (isLowSurrogate(unit) || isStrippedInvisibleCode(unit)) {
      dirty = true;
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (unit === 0x0d) {
      dirty = true;
      out += `${text.slice(chunkStart, i)}\n`;
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) i += 1;
      chunkStart = i + 1;
      continue;
    }
    if (unit === 0x2028 || unit === 0x2029) {
      dirty = true;
      out += `${text.slice(chunkStart, i)}\n`;
      chunkStart = i + 1;
      continue;
    }
    if (unit !== 0x0a && isControlCode(unit)) {
      dirty = true;
      out += `${text.slice(chunkStart, i)} `;
      chunkStart = i + 1;
    }
  }
  if (!dirty) return text;
  return out + text.slice(chunkStart);
}

// Text as it is checked and stored: Unicode NFKC, no format or invisible characters (bidi marks, zero-width joiners, fillers, variation selectors, Khmer inherent vowels, Unicode tags: they would hide a digit or a dot from the checks below) and no control
// characters other than a line break, no carriage returns, blank lines folded. The server stores and sends this form, never what the client sent.
export function followupClean(text: string, oneLine: boolean): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  const flat = normalizeControlsAndLineBreaks(stripLoneSurrogatesAndInvisibles(text).normalize('NFKC'));
  const lines = oneLine ? flat.replace(/\n+/g, ' ') : flat.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return lines.replace(/[ \t]{2,}/g, ' ').trim();
}

// The rules of packages/agent reminder.ts (the same words checks the payment reminder's model text goes through), kept here, in the contract, because the module's send command
// applies them to whatever the client sends: "this text came from Vy" is something the server cannot trust (a client can send anything), so the checks, not the flag, are the gate.
// A digit of any script, a currency sign and a number said in words are figures: the facts of the mail are the summary's, and the words around them state none.
const NUMBER_AND_MAGNITUDE_WORDS = new Set([
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty', 'forty',
  'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundred', 'thousand', 'million', 'billion',
  'trăm', 'nghìn', 'ngàn', 'triệu', 'tỷ', 'tỉ',
]);
const VI_NUMBER_BEFORE_UNIT_CORE = /(?:một|hai|ba|bốn|tư|năm|sáu|bảy|tám|chín|mười|mươi|mốt|lăm|mấy)(?:\s+(?:mươi|mốt|lăm|mười))?\s+(?:ngày|tuần|tháng|quý|năm|đồng|đô|giờ|phút)/giu;
const CURRENCY_SIGN = /[$€£¥₫₩₹]/u;
const AT_OBFUSCATED = /[[(]\s*at\s*[\])]/i;
const DOT_OBFUSCATED = /[[(]\s*(?:\.|dot)\s*[\])]/gi;
const DOT_WORD = /dot/gi;
const WWW_WORD = /www/gi;

// Scan maximal Unicode letter runs once in O(n) so longer prefixed words ("fourteen", "seventeen", "sixty", "ninety") are never shadowed by shorter prefixes.
function hasNumberOrMagnitudeWord(text: string): boolean {
  let wordStart = -1;
  for (let i = 0; i < text.length; ) {
    const entry = codePointAtPos(text, i);
    if (entry === null) break;
    if (isLetterChar(entry.ch, entry.cp)) {
      if (wordStart < 0) wordStart = i;
    } else if (wordStart >= 0) {
      if (NUMBER_AND_MAGNITUDE_WORDS.has(text.slice(wordStart, i).toLowerCase())) return true;
      wordStart = -1;
    }
    i += entry.size;
  }
  return wordStart >= 0 && NUMBER_AND_MAGNITUDE_WORDS.has(text.slice(wordStart).toLowerCase());
}

function hasLetterBoundedMatch(text: string, pattern: RegExp): boolean {
  pattern.lastIndex = 0;
  let match = pattern.exec(text);
  while (match !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (!isLetterBefore(text, start) && !isLetterAfter(text, end)) return true;
    pattern.lastIndex = start + 1;
    match = pattern.exec(text);
  }
  return false;
}

function hasDotBetweenLetters(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code !== 0x2e && code !== 0x3002 && code !== 0xff0e && code !== 0xff61) continue;
    if (!isLetterAfter(text, i + 1)) continue;
    let left = i;
    while (left > 0) {
      const prev = codePointBefore(text, left);
      if (prev === null || !isCombiningMarkCode(prev.cp)) break;
      left -= prev.size;
    }
    if (isLetterBefore(text, left)) return true;
  }
  return false;
}

function hasObfuscatedDotBetweenLetters(text: string): boolean {
  DOT_OBFUSCATED.lastIndex = 0;
  let match = DOT_OBFUSCATED.exec(text);
  while (match !== null) {
    let left = match.index;
    while (left > 0 && isWhitespaceCode(text.charCodeAt(left - 1))) left -= 1;
    let right = match.index + match[0].length;
    while (right < text.length && isWhitespaceCode(text.charCodeAt(right))) right += 1;
    if (isLetterBefore(text, left) && isLetterAfter(text, right)) return true;
    DOT_OBFUSCATED.lastIndex = match.index + 1;
    match = DOT_OBFUSCATED.exec(text);
  }
  return false;
}

function hasSpacedDotWordBetweenLetters(text: string): boolean {
  DOT_WORD.lastIndex = 0;
  let match = DOT_WORD.exec(text);
  while (match !== null) {
    let left = match.index;
    while (left > 0 && isWhitespaceCode(text.charCodeAt(left - 1))) left -= 1;
    let right = match.index + match[0].length;
    while (right < text.length && isWhitespaceCode(text.charCodeAt(right))) right += 1;
    if (left < match.index && right > match.index + match[0].length && isLetterBefore(text, left) && isLetterAfter(text, right)) {
      return true;
    }
    DOT_WORD.lastIndex = match.index + 1;
    match = DOT_WORD.exec(text);
  }
  return false;
}

// Anything that reads as an address: a dot between letters, an obfuscated dot or at sign, a scheme, "www", "@".
function hasAddress(text: string): boolean {
  if (text.includes('@') || text.includes('://') || AT_OBFUSCATED.test(text)) return true;
  if (hasDotBetweenLetters(text)) return true;
  if (hasObfuscatedDotBetweenLetters(text)) return true;
  if (hasSpacedDotWordBetweenLetters(text)) return true;
  return hasLetterBoundedMatch(text, WWW_WORD);
}

const BARE_TLDS = new Set([
  'com', 'net', 'org', 'vn', 'io', 'co', 'me', 'ly', 'app', 'info', 'biz', 'edu', 'gov', 'xyz', 'site', 'link', 'shop', 'online',
  'cc', 'tv', 'ai', 'dev', 'ink', 'top', 'club', 'live', 'store', 'page', 'click', 'to', 'gl', 'cn', 'ru', 'us', 'uk', 'jp', 'kr', 'test',
]);

function isWordChar(ch: string): boolean {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return false;
  return isLetterChar(ch, cp) || isUnicodeNumber(cp);
}

function trimToWord(token: string): string {
  const chars = [...token];
  let from = 0;
  let to = chars.length;
  while (from < to && !isWordChar(chars[from] as string)) from += 1;
  while (to > from && !isWordChar(chars[to - 1] as string)) to -= 1;
  return chars.slice(from, to).join('');
}

// Any ASCII punctuation but the dot and the hyphen, and spaces, end a word: so does what is glued to a domain (a,123.com, a|x.com, a/x.com, a_x.com). Letters and digits of any
// script stay in the word, so "chốt.Co" is one word with a non-ASCII letter and is not a domain.
const WORD_BREAK = /[\s!-,/:-@[-`{-~]+/u;

function isSpacedDotLeft(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || isAsciiDigit(code) || code === 0x2d;
}

function isSpacedDotRight(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || isAsciiDigit(code) || code === 0x2d;
}

// Spaces around a dot between two ASCII words (abc . com) read as the dot they hide (#4553). A capital after the dot is a new sentence ("Xong . Ai làm"), not a domain.
function collapseSpacedDots(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if ((ch === 0x20 || ch === 0x09) && i > 0 && isSpacedDotLeft(text.charCodeAt(i - 1))) {
      let j = i;
      while (j < text.length && (text.charCodeAt(j) === 0x20 || text.charCodeAt(j) === 0x09)) j += 1;
      if (j < text.length && text.charCodeAt(j) === 0x2e) {
        let k = j + 1;
        while (k < text.length && (text.charCodeAt(k) === 0x20 || text.charCodeAt(k) === 0x09)) k += 1;
        if (k > j + 1 && k < text.length && isSpacedDotRight(text.charCodeAt(k))) {
          out += '.';
          i = k;
          continue;
        }
      }
    }
    out += text[i] as string;
    i += 1;
  }
  return out;
}

/**
 * Whether a text carries a bare domain link (including numeric-prefix domains such as 123.com or 1.ai). Punctuation glued to a domain (a,123.com, a|x.com) does not hide one, an
 * ideographic full stop (123。com) and spaces around a dot (abc . com) read as the dot they stand for (#4479, #4553).
 */
export function followupHasBareLink(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  const cleaned = followupClean(text, false);
  if (cleaned === '') return false;
  const base = cleaned.replace(/[。｡]/gu, '.');
  const collapsed = collapseSpacedDots(base);
  // The text as it is and with the spaced dots closed: closing them can join two words into one that is no domain, so a link seen before is still seen.
  const forms = collapsed === base ? [base] : [base, collapsed];
  for (const form of forms) {
    for (const raw of form.split(WORD_BREAK)) {
      const token = trimToWord(raw).toLowerCase();
      if (token === '') continue;
      const labels = token.split('.');
      if (labels.length < 2 || labels.some((l) => l === '')) continue;
      const tld = labels[labels.length - 1] as string;
      if (BARE_TLDS.has(tld) && labels.every((l) => [...l].every((c) => (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '-'))) return true;
    }
  }
  return false;
}

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = month === 2 ? (isLeap ? 29 : 28) : month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
  return day <= daysInMonth;
}

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseStrictIsoDay(day: unknown): { year: string; month: string; day: string; iso: string } | null {
  if (typeof day !== 'string') return null;
  const match = ISO_DAY_RE.exec(day);
  if (match === null) return null;
  const yearStr = match[1] as string;
  const monthStr = match[2] as string;
  const dayStr = match[3] as string;
  if (!isValidGregorianDate(Number(yearStr), Number(monthStr), Number(dayStr))) return null;
  return { year: yearStr, month: monthStr, day: dayStr, iso: day };
}

const GROUPED_INTEGER = /^[1-9]\d{0,2}(?:\.\d{3})+$/;
const DASH_DATE_YMD = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DASH_DATE_DMY = /^(0[1-9]|[12]\d|3[01])-(0[1-9]|1[0-2])-(\d{4})$/;
// A day written with dots (28.11.2026): eight digits that are not a contact. The year is 19xx or 20xx, so a phone such as 09.12.4567 is not let through as one.
const DOT_DATE_RE = /^(0?[1-9]|[12]\d|3[01])\.(0?[1-9]|1[0-2])\.((?:19|20)\d{2})$/;

function isValidDashDate(span: string): boolean {
  const ymd = DASH_DATE_YMD.exec(span);
  if (ymd !== null) return isValidGregorianDate(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]));
  const dmy = DASH_DATE_DMY.exec(span);
  if (dmy !== null) return isValidGregorianDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
  return false;
}

function isValidDotDate(span: string): boolean {
  const match = DOT_DATE_RE.exec(span);
  if (match === null) return false;
  return isValidGregorianDate(Number(match[3]), Number(match[2]), Number(match[1]));
}

// A hyphen with spaces around it, then a digit group: how a phone number is sometimes typed by hand (090 - 123 - 4567). The group is captured to see whether it holds a dot.
const SPACED_DASH_DIGITS = /^[ \t]*-[ \t]*(\d+(?:\.\d+)*)/;
// One dot or several, then a digit: the dot joins the digits on both sides of it (090.123.4567, 15.000.000).
const DOTS_DIGIT = /^\.+\d/;
// A dot, spaces, then a digit: a phone typed as "090. 123. 4567".
const DOT_SPACE_DIGIT = /^\.[ \t]+\d/;
const UNSPACED_DASH = /\d-\d/;
// A run joined through a hyphen with spaces needs nine digits (a Vietnamese mobile has ten, eleven with 84): shorter ones are times (0900 - 1700), days (05 - 10 - 2026) and ranges.
const SPACED_RUN_DIGITS_MIN = 9;
// The dashes NFKC leaves alone (hyphen, non-breaking hyphen, figure dash, en dash, em dash, horizontal bar, minus sign) read as the hyphen they stand for (#4553).
const OTHER_DASHES = /[\u2010-\u2015\u2212]/gu;
// A run that opens like a phone number (0, 84 or +country digit) and goes on through groups of two digits or more split by a hyphen, a slash or an underscore (spaces allowed around it),
// a comma with no space after it, a single line break, or spaces: 090/123/4567, 090_123_4567, 090,123,4567, 090-123 - 4567, 090 on one line and 123 4567 on the next. A comma and a
// space, and a group of one digit, are a list (01, 02, 03; 0/1/2), not a number. A run does not start inside a date or number (right after a digit and a hyphen or slash).
const PHONE_LEAD_RUN_SOURCE = '(?:\\+[ \\t]?\\d|0|84)\\d*(?:(?:[ \\t]*[-/_][ \\t]*(?:\\r?\\n[ \\t]*)?|,|[ \\t]*\\r?\\n[ \\t]*|[ \\t]+)\\d{2,})+';
// A run that does not open like a phone number but is short groups split by spaced hyphens and ends in a group of four digits: 90 - 123 - 4567, 415 - 555 - 2671. A range, or tiers
// of figures (100 - 200 - 300), are not one.
const PHONE_LEADLESS_RUN_SOURCE = '\\d{1,3}(?:[ \\t]+-[ \\t]+\\d{1,4})+[ \\t]+-[ \\t]+\\d{4}(?!\\d)';
// A day that opens a run (28/11/2026, 05 - 10 - 2026, 2026-11-28, or only a day and a month: 08/12) is a date. What follows it may still be a contact: see hasLoosePhone.
const DATE_START_YMD = /^(\d{4})-(\d{2})-(\d{2})(?!\d|[-/.]\d)/;
const DATE_START_DMY = /^(0?[1-9]|[12]\d|3[01])[ \t]*[-/.][ \t]*(0?[1-9]|1[0-2])(?:[ \t]*[-/.][ \t]*((?:19|20)\d{2}))?(?!\d|[-/.]\d)/;

function matchLeadingValidDateLength(run: string): number {
  const ymd = DATE_START_YMD.exec(run);
  if (ymd !== null) {
    return isValidGregorianDate(Number(ymd[1]), Number(ymd[2]), Number(ymd[3])) ? ymd[0].length : 0;
  }
  const dmy = DATE_START_DMY.exec(run);
  if (dmy !== null) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    // Without an explicit year (e.g. 29/02), validate against a leap year so valid day/month pairs pass while impossible ones (31/02, 31/04) fail.
    const year = dmy[3] !== undefined ? Number(dmy[3]) : 2024;
    return isValidGregorianDate(year, month, day) ? dmy[0].length : 0;
  }
  return 0;
}

function hasForbiddenPhonePrefix(text: string, idx: number): boolean {
  if (idx <= 0) return false;
  const prev = text.charCodeAt(idx - 1);
  if (isAsciiDigit(prev) || prev === 0x2e) return true;
  if ((prev === 0x2d || prev === 0x2f) && idx >= 2 && isAsciiDigit(text.charCodeAt(idx - 2))) return true;
  return false;
}

// The phone shapes the run scan below does not join: other separators, a line break, a number typed without its leading 0. Nine digits or more, as a Vietnamese mobile has ten
// (eleven with 84) and a time (0900 - 1700) or a day has eight. These only add refusals: the run scan still decides everything it decided before.
function hasLoosePhone(normalized: string): boolean {
  for (const source of [PHONE_LEAD_RUN_SOURCE, PHONE_LEADLESS_RUN_SOURCE]) {
    const pattern = new RegExp(source, 'g');
    let found = pattern.exec(normalized);
    while (found !== null) {
      if (hasForbiddenPhonePrefix(normalized, found.index)) {
        let nextIdx = found.index + 1;
        while (nextIdx < normalized.length && hasForbiddenPhonePrefix(normalized, nextIdx)) nextIdx += 1;
        pattern.lastIndex = nextIdx;
        found = pattern.exec(normalized);
        continue;
      }
      const dateLen = matchLeadingValidDateLength(found[0]);
      // A valid date opens the run: the date is not a contact, but what follows it may be (05/12/2026, 090_123_4567).
      if (dateLen > 0) {
        if (hasLoosePhone(found[0].slice(dateLen))) return true;
        found = pattern.exec(normalized);
        continue;
      }
      if (found[0].replace(/\D/gu, '').length >= SPACED_RUN_DIGITS_MIN) return true;
      found = pattern.exec(normalized);
    }
  }
  return false;
}

/** Whether a cleaned text holds a phone number or an 8+-digit contact/ID run (allowing grouped thousands integers like 15.000.000, dash dates like 2026-11-15 and dot dates like 28.11.2026). */
export function followupHasPhoneOrLongDigits(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  const normalized = followupClean(text, false);
  if (normalized === '') return false;
  const dashed = normalized.replace(OTHER_DASHES, '-');
  // The run scan reads the text as typed and with the other dashes as hyphens, so a text it refused before is refused still; the loose shapes read the second.
  return hasLongDigitRun(normalized) || (dashed !== normalized && hasLongDigitRun(dashed)) || hasLoosePhone(dashed);
}

function hasLongDigitRun(normalized: string): boolean {
  let start = -1;
  let last = -1;
  let digitCount = 0;
  let spacedRun = false;
  const standsAlone = (span: string): boolean => GROUPED_INTEGER.test(span) || isValidDashDate(span) || isValidDotDate(span);
  const flush = () => {
    if (start >= 0) {
      const span = normalized.slice(start, last + 1);
      if (digitCount >= (spacedRun ? SPACED_RUN_DIGITS_MIN : 8) && !standsAlone(span)) return true;
    }
    start = -1;
    last = -1;
    digitCount = 0;
    spacedRun = false;
    return false;
  };
  for (let i = 0; i <= normalized.length; i += 1) {
    const c = i < normalized.length ? (normalized[i] as string) : '';
    const digit = c >= '0' && c <= '9';
    if (digit) {
      if (start < 0) start = i;
      last = i;
      digitCount += 1;
      continue;
    }
    const span = start >= 0 ? normalized.slice(start, last + 1) : '';
    const joinSpace = start >= 0 && (c === ' ' || c === '\t') && normalized[i + 1] !== '-' && !standsAlone(span);
    const joinDash = start >= 0 && c === '-' && normalized[i - 1] !== ' ' && normalized[i + 1] !== ' ';
    // A phone typed with spaces around its hyphens (090 - 123 - 4567) or after its dots (090. 123. 4567) is one run. Only a run that opens like a phone number (0, 84 or +) is joined
    // this way, so a range of figures (1000 - 2000, 2025 - 2026) or a sentence ("Năm 2025. 2026 ...") is not read as one; a run that holds a date, a grouped number or a dotted
    // time (08.30 - 11.30) stands alone, and so does a group that follows a hyphen with a dot in it (0 - 15.000.000).
    const phoneLead = normalized[start] === '0' || normalized.startsWith('84', start) || normalized[start - 1] === '+';
    const phoneRun = start >= 0 && phoneLead && !standsAlone(span);
    const dashed = start >= 0 && (c === ' ' || c === '\t' || c === '-') ? SPACED_DASH_DIGITS.exec(normalized.slice(i)) : null;
    const joinSpacedDash = phoneRun && !joinDash && dashed !== null && !(dashed[1] ?? '').includes('.') && !span.includes('.') && !UNSPACED_DASH.test(span);
    const joinDotSpace = phoneRun && c === '.' && DOT_SPACE_DIGIT.test(normalized.slice(i));
    const joinParen = start >= 0 && (c === ')' || (c === '(' && digitCount <= 3));
    // A dot joins two digits (090.123.4567, 15.000.000), not a full stop that ends a sentence ("Năm 2025. 2026 ...").
    const joinDot = start >= 0 && c === '.' && DOTS_DIGIT.test(normalized.slice(i));
    if (joinSpacedDash) spacedRun = true;
    if (joinSpace || joinDash || joinSpacedDash || joinDotSpace || joinParen || joinDot) continue;
    if (flush()) return true;
  }
  return false;
}

const lengthOf = (text: string): number => Array.from(text).length;

/** Why a piece of words (greeting, lead, closing) may not be sent, or null. The text is the cleaned one (followupClean). */
export function followupWordsProblem(clean: string, max: number): FollowupTextProblem | null {
  if (typeof clean !== 'string') return 'EMPTY';
  const normalized = followupClean(clean, false);
  if (normalized === '') return 'EMPTY';
  if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return 'TOO_LONG';
  if (lengthOf(normalized) > Math.floor(max)) return 'TOO_LONG';
  if (
    hasUnicodeNumber(normalized) ||
    CURRENCY_SIGN.test(normalized) ||
    hasNumberOrMagnitudeWord(normalized) ||
    hasLetterBoundedMatch(normalized, VI_NUMBER_BEFORE_UNIT_CORE)
  ) {
    return 'FIGURES';
  }
  if (hasAddress(normalized)) return 'LINK';
  return null;
}

/** Why a subject may not be sent, or null: one line, a length, and no address or link. A subject may hold a digit (the default names the meeting, "Họp 15/11"), so no figures rule. */
export function followupSubjectProblem(clean: string): FollowupTextProblem | null {
  if (typeof clean !== 'string') return 'EMPTY';
  const normalized = followupClean(clean, true);
  if (normalized === '') return 'EMPTY';
  if (lengthOf(normalized) > FOLLOWUP_SUBJECT_MAX) return 'TOO_LONG';
  if (hasAddress(normalized) || followupHasBareLink(normalized)) return 'LINK';
  return null;
}

/**
 * Why a personal note body sent by the recorder may not be sent, or null.
 * Intentionally allows the recorder to keep grounded figures from the meeting facts or edit dates/counts in their own voice, while strictly blocking
 * empty/overlong notes, links/domains, email addresses, and phone numbers / 8+-digit contact runs (Vy's generated note is additionally held to exact numeric grounding in packages/agent).
 */
export function followupNoteProblem(clean: string): FollowupTextProblem | null {
  if (typeof clean !== 'string') return 'EMPTY';
  const normalized = followupClean(clean, false);
  if (normalized === '') return 'EMPTY';
  if (lengthOf(normalized) > FOLLOWUP_NOTE_MAX) return 'TOO_LONG';
  if (hasAddress(normalized) || followupHasBareLink(normalized)) return 'LINK';
  if (followupHasPhoneOrLongDigits(normalized)) return 'CONTACT';
  return null;
}

export const zFollowupWords = z.strictObject({
  subject: z.string(),
  greeting: z.string(),
  lead: z.string(),
  closing: z.string(),
});
export type FollowupWords = z.infer<typeof zFollowupWords>;

// The facts of the mail: the meeting's summary, decisions and action items from the chosen stage.
export const zFollowupItem = z.strictObject({ title: z.string(), who: z.string(), when: z.string() });
export const zFollowupFacts = z.strictObject({
  summary: z.string(),
  decisions: z.array(z.string()),
  items: z.array(zFollowupItem),
});
export type FollowupFacts = z.infer<typeof zFollowupFacts>;

// Secondary language facts included alongside primary facts in a combined bilingual VI/EN follow-up email (#8238).
export const zFollowupSecondary = z.strictObject({
  lang: zMeetingLanguage,
  facts: zFollowupFacts,
});
export type FollowupSecondary = z.infer<typeof zFollowupSecondary>;

/** Default fixed words for a combined VI/EN bilingual follow-up email (no figures in greeting/lead/closing, no links, works with AI off; #8238). */
export function followupBilingualFixedWords(day: string): FollowupWords {
  const parsed = parseStrictIsoDay(day);
  const subject = parsed !== null ? `Tóm tắt cuộc họp ${parsed.day}/${parsed.month}/${parsed.year} / Meeting summary, ${parsed.iso}` : 'Tóm tắt cuộc họp / Meeting summary';
  return {
    subject,
    greeting: 'Xin chào / Hello,',
    lead: 'Cảm ơn bạn đã dành thời gian cho cuộc họp. Dưới đây là bản tóm tắt song ngữ, các quyết định và việc cần làm. / Thank you for your time in the meeting. Below are the bilingual summary, decisions and action items.',
    closing: 'Nếu có điều gì chưa đúng, bạn hãy báo lại để mình chỉnh. / If anything looks wrong, please let me know. Thank you.',
  };
}

// Who the draft suggests: on published, the meeting's attendees (readers that are members) and linked contacts; on unpublished draft, only linked external contacts.
export const FOLLOWUP_RECIPIENT_KINDS = ['attendee', 'party'] as const;
export const zFollowupRecipient = z.strictObject({
  kind: z.enum(FOLLOWUP_RECIPIENT_KINDS),
  id: zId,
  name: z.string(),
  email: z.string(),
  // A mail for this meeting already went to this address (queued, sent or delivered): sending again needs the recorder's tick.
  alreadySent: z.boolean(),
  // The address is on a domain that is not one of the org's own, or on a free-mail domain (#12169): the dialog labels it. A reader flagged so needs the recorder's tick like any outsider before the send; a contact linked to the meeting needs none. Left out by a server that does not flag.
  external: z.boolean().optional(),
});
export type FollowupRecipient = z.infer<typeof zFollowupRecipient>;

export const zFollowupDraftAsk = zMeetingRef.extend({
  stage: z.enum(FOLLOWUP_STAGES).optional(),
  versionLanguage: zMeetingLanguage.optional(),
  bilingual: z.boolean().optional(),
});
export type FollowupDraftAsk = z.infer<typeof zFollowupDraftAsk>;

export const zFollowupDraft = z.strictObject({
  meetingId: zId,
  lang: zMeetingLanguage,
  org: z.string(),
  // Which stage these facts and recipients came from ('published' by default when available, else 'draft').
  stage: z.enum(FOLLOWUP_STAGES).optional(),
  hasPublished: z.boolean().optional(),
  hasDraft: z.boolean().optional(),
  // Published second-language minutes versions available for this meeting (vi/en).
  availableVersions: z.array(zMeetingLanguage).max(MEETING_LANGUAGES.length).optional(),
  // True when drafting a combined VI/EN bilingual follow-up email (#8238).
  bilingual: z.boolean().optional(),
  secondary: zFollowupSecondary.optional(),
  // What the recorder reviewed: a key over the stage + facts + ids + updated_at timestamps (plus version stamp when a published version is chosen).
  // The send rebuilds the facts and refuses (STALE_FOLLOWUP) when the stage or version changed since.
  factsKey: z.string(),
  facts: zFollowupFacts,
  // The fixed words, the same whether or not a model is on.
  words: zFollowupWords,
  recipients: z.array(zFollowupRecipient).max(FOLLOWUP_RECIPIENTS_MAX),
  // The org's own mail domains (its members' address domains and its verified sender domain), domains only and never an address, so the dialog can flag a typed address the same way the send does (#12169).
  internalDomains: z.array(z.string().max(253)).max(FOLLOWUP_INTERNAL_DOMAINS_MAX).optional(),
  // The sends this meeting may still have in the rolling 24 hours.
  sendsLeft: z.number().int().min(0),
});
export type FollowupDraft = z.infer<typeof zFollowupDraft>;

// Vy's words for the lead-in and the closing (ask, then answer): a read, nothing stored. `ai` names what happened; `words` is null unless it is 'used'.
export const FOLLOWUP_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed'] as const;
export const zFollowupWordingAsk = zMeetingRef.extend({
  stage: z.enum(FOLLOWUP_STAGES).optional(),
  versionLanguage: zMeetingLanguage.optional(),
  hint: z.string().trim().max(FOLLOWUP_HINT_MAX).optional(),
});
export type FollowupWordingAsk = z.infer<typeof zFollowupWordingAsk>;
export const zFollowupWording = z.strictObject({
  ai: z.enum(FOLLOWUP_AI_STATES),
  words: z.strictObject({ lead: z.string(), closing: z.string() }).nullable(),
});
export type FollowupWording = z.infer<typeof zFollowupWording>;

// Member-scoped Vy generating a personal-note follow-up body from the recorder's minutes facts (#4292, ADR-0049 stage A).
export const FOLLOWUP_NOTE_STATES = ['used', 'none', 'off', 'busy', 'budget', 'failed'] as const;
export const zFollowupNoteStatus = z.strictObject({
  meetingId: zId,
  enabled: z.boolean(),
  reason: z.enum(['off', 'forbidden', 'paused', 'budget', 'not_recorder']).nullable(),
});
export type FollowupNoteStatus = z.infer<typeof zFollowupNoteStatus>;

export const zFollowupNoteStart = zMeetingRef.extend({
  stage: z.enum(FOLLOWUP_STAGES).optional(),
  versionLanguage: zMeetingLanguage.optional(),
});
export const zFollowupNoteStarted = z.strictObject({
  meetingId: zId,
  runId: zId,
  stage: z.enum(FOLLOWUP_STAGES),
});
export type FollowupNoteStarted = z.infer<typeof zFollowupNoteStarted>;

export const zFollowupNoteAsk = zMeetingRef.extend({
  stage: z.enum(FOLLOWUP_STAGES).optional(),
  versionLanguage: zMeetingLanguage.optional(),
  hint: z.string().trim().max(FOLLOWUP_HINT_MAX).optional(),
});
export type FollowupNoteAsk = z.infer<typeof zFollowupNoteAsk>;

export const zFollowupNoteAnswer = z.strictObject({
  ai: z.enum(FOLLOWUP_NOTE_STATES),
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable(),
  note: z.string().nullable(),
  dropped: z.number().int().min(0).max(100),
});
export type FollowupNoteAnswer = z.infer<typeof zFollowupNoteAnswer>;

const zAddress = z.string().trim().max(254);
export const zFollowupSend = zMeetingRef.extend({
  style: z.enum(FOLLOWUP_STYLES).default('structured'),
  stage: z.enum(FOLLOWUP_STAGES).default('published'),
  versionLanguage: zMeetingLanguage.optional(),
  bilingual: z.boolean().optional(),
  factsKey: z.string().min(1).max(100),
  subject: z.string().max(1000),
  greeting: z.string().max(2000).default(''),
  lead: z.string().max(5000).default(''),
  closing: z.string().max(3000).default(''),
  body: z.string().max(12_000).optional(),
  // Required true when sending from an unpublished draft (`stage: 'draft'`).
  confirmUnpublished: z.boolean().default(false),
  // The addresses the recorder chose (the suggestions they kept and any they added), at most FOLLOWUP_RECIPIENTS_MAX.
  recipients: z.array(zAddress).min(1).max(FOLLOWUP_RECIPIENTS_MAX),
  // Addresses that are neither a suggested recipient nor the recorder, ticked one by one by the recorder: without the tick the send is refused.
  confirmedOutsiders: z.array(zAddress).max(FOLLOWUP_RECIPIENTS_MAX),
  // The recorder's tick that a mail already went to an address for this meeting and they mean to send again.
  confirmRepeat: z.boolean(),
  // The text came from Vy, and "Tôi đã đọc" is ticked. The server cannot know where a text came from, so it checks every text;
  // the flag is the recorder's own statement that they read it, and a send that says the words are Vy's without the tick is refused.
  fromVy: z.boolean(),
  reviewed: z.boolean(),
});
export type FollowupSend = z.infer<typeof zFollowupSend>;
export const zFollowupSendCall = zFollowupSend.extend({ idempotencyKey: zId });

export const zFollowupSent = z.strictObject({
  meetingId: zId,
  // One id for the mails of this send: the cap counts these.
  batchId: zId,
  queued: z.number().int(),
  // Addresses the mail pipeline refused to send to (a hard bounce or a complaint earlier): recorded, never sent.
  suppressed: z.number().int(),
});
export type FollowupSent = z.infer<typeof zFollowupSent>;

// The action items a mail carried, as they stood when it went out (#7191): the item and a fingerprint of its words. A customer's reply is judged only against an item whose words still are
// what the mail said (an edit after the send changes the fingerprint), so an old OK is never read as an OK to the new text. Optional so a mail queued before this field keeps validating.
export const FOLLOWUP_STAMP_MAX = 50;
const zFollowupStamp = z.array(z.strictObject({ id: zId, fp: z.string().regex(/^[0-9a-f]{32}$/) })).max(FOLLOWUP_STAMP_MAX);
export type FollowupStamp = z.infer<typeof zFollowupStamp>;

// The merge data of one queued mail (mail_message.payload), validated strictly at the send and read again by the worker's template (tolerantly, see zFollowupMailRead below):
// keeps structured payloads 100% backward-compatible for any already-queued mail rows, and supports personal_note payloads.
const zFollowupStructuredMail = z.strictObject({
  style: z.literal('structured').optional(),
  lang: zMeetingLanguage,
  org: z.string().max(200),
  batch: zId,
  greeting: z.string().max(FOLLOWUP_GREETING_MAX),
  lead: z.string().max(FOLLOWUP_LEAD_MAX),
  closing: z.string().max(FOLLOWUP_CLOSING_MAX),
  facts: zFollowupFacts,
  secondary: zFollowupSecondary.optional(),
  stamp: zFollowupStamp.optional(),
});
const zFollowupPersonalNoteMail = z.strictObject({
  style: z.literal('personal_note'),
  lang: zMeetingLanguage,
  org: z.string().max(200),
  batch: zId,
  body: z.string().min(1).max(FOLLOWUP_NOTE_MAX),
  stamp: zFollowupStamp.optional(),
});
export const zFollowupMail = z.union([zFollowupStructuredMail, zFollowupPersonalNoteMail]);
export type FollowupMail = z.infer<typeof zFollowupMail>;
// The same merge data as the WORKER reads it (#7251): a key it does not know is dropped, not refused, while every key it knows is still required and typed as above. The writers keep the strict schema (a send
// refuses unknown fields, so nothing unchecked is ever stored); a rolling deploy can have a worker still on the old contract meet a payload the new kernel wrote with a new optional key, and a strict read would
// fail that mail for good (TEMPLATE_DATA is final). Built from the strict schemas' own shapes, so the two cannot drift: a payload missing a key, with a wrong type, or too long still fails, and an unknown key is never rendered.
const zFollowupFactsRead = z.object({ ...zFollowupFacts.shape, items: z.array(z.object(zFollowupItem.shape)) });
export const zFollowupMailRead = z.union([
  z.object({
    ...zFollowupStructuredMail.shape,
    facts: zFollowupFactsRead,
    secondary: z.object({ lang: zMeetingLanguage, facts: zFollowupFactsRead }).optional(),
  }),
  z.object(zFollowupPersonalNoteMail.shape),
]);
export type FollowupStructuredMail = z.infer<typeof zFollowupStructuredMail>;
export type FollowupPersonalNoteMail = z.infer<typeof zFollowupPersonalNoteMail>;

function hasNonWhitespaceControl(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if ((unit < 0x20 && (unit < 0x09 || unit > 0x0d)) || (unit >= 0x7f && unit <= 0x9f)) return true;
  }
  return false;
}

/** An address as the checks read it: invisible chars stripped without NFKC rewriting, trimmed and lower-cased, one valid mailbox, or null. */
export function followupAddress(value: string): string | null {
  if (typeof value !== 'string' || hasNonWhitespaceControl(value)) return null;
  const address = stripLoneSurrogatesAndInvisibles(value).trim().toLowerCase();
  return isMailAddress(address) ? address : null;
}

// ---- external domains (#12169): which recipients are outside the org's own mail domains.

/** Domains of free-mail services: an address there is never the org's own, even when a member uses one (a member's gmail address makes no own domain). A subdomain of one counts as the same service. */
export const FOLLOWUP_FREE_MAIL_DOMAINS: readonly string[] = [
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.com.vn',
  'ymail.com',
  'rocketmail.com',
  'outlook.com',
  'outlook.com.vn',
  'hotmail.com',
  'hotmail.com.vn',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'zoho.com',
  'mail.com',
  'gmx.com',
  'gmx.net',
  'yandex.com',
  'yandex.ru',
  'mail.ru',
  'qq.com',
  '163.com',
  '126.com',
  'naver.com',
  'daum.net',
  'hanmail.net',
  'vnn.vn',
  'hotmail.fr',
  'yahoo.co.uk',
  'yahoo.co.jp',
  'gmx.de',
  'web.de',
  'fastmail.com',
  'tutanota.com',
  'zohomail.com',
];

/** Public suffixes with two labels that a deployment's own domain list could name by mistake: such a name is never an own domain (it would make every company under it "own"), and a real domain under one is judged on its own. */
export const FOLLOWUP_PUBLIC_SUFFIXES: readonly string[] = [
  'com.vn',
  'net.vn',
  'org.vn',
  'edu.vn',
  'gov.vn',
  'ac.vn',
  'biz.vn',
  'info.vn',
  'name.vn',
  'pro.vn',
  'health.vn',
  'int.vn',
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'me.uk',
  'com.au',
  'net.au',
  'org.au',
  'co.jp',
  'co.kr',
  'co.nz',
  'co.id',
  'co.th',
  'co.in',
  'co.za',
  'com.sg',
  'com.my',
  'com.cn',
  'com.hk',
  'com.tw',
  'com.br',
];

// A domain in its ASCII form, lower case and without a closing dot, or null: addresses arrive in punycode (`mail-address.ts`), and an own domain stored in Unicode is read in the same form.
function asciiDomain(domain: string): string | null {
  const host = domain.trim().toLowerCase().replace(/\.$/u, '');
  if (host === '') return null;
  if (/^[\u0021-\u007e]+$/u.test(host)) return host;
  try {
    const ascii = new URL(`http://${host}`).hostname.toLowerCase();
    return ascii === '' ? null : ascii;
  } catch {
    return null;
  }
}

// The domain is the base itself or one of its subdomains, on the dot: "mail.acme.vn" is under "acme.vn", "notacme.vn" and "acme.vn.evil.test" are not.
const underDomain = (domain: string, base: string): boolean => domain === base || domain.endsWith(`.${base}`);

/** True when the domain is a free-mail service (gmail.com and the like, subdomains included). */
export function followupIsFreeMailDomain(domain: string): boolean {
  const host = asciiDomain(domain);
  return host !== null && FOLLOWUP_FREE_MAIL_DOMAINS.some((free) => underDomain(host, free));
}

/** True when the domain is itself a public suffix of the list (com.vn, co.uk), not a name under one. */
export function followupIsPublicSuffix(domain: string): boolean {
  const host = asciiDomain(domain);
  return host !== null && FOLLOWUP_PUBLIC_SUFFIXES.includes(host);
}

/** The domains of a list of addresses as own domains: valid mailboxes only, free mail and bare public suffixes left out, each once, sorted, at most `FOLLOWUP_INTERNAL_DOMAINS_MAX`. */
export function followupOwnDomainsOf(addresses: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of addresses) {
    const address = followupAddress(raw);
    if (address === null) continue;
    const domain = asciiDomain(address.slice(address.lastIndexOf('@') + 1));
    if (domain !== null && !followupIsFreeMailDomain(domain) && !followupIsPublicSuffix(domain)) out.add(domain);
  }
  return [...out].sort().slice(0, FOLLOWUP_INTERNAL_DOMAINS_MAX);
}

/**
 * Whether a recipient is outside the org: its domain is a free-mail domain, or is neither one of the org's own domains nor a subdomain of one. An address that is not one valid mailbox is outside too (it cannot be
 * sent, and the check fails closed). The local part decides nothing ("a+b@example.test" is on example.test), and case does not matter.
 */
export function followupIsExternalAddress(address: string, internalDomains: readonly string[]): boolean {
  const clean = followupAddress(address);
  if (clean === null) return true;
  const domain = asciiDomain(clean.slice(clean.lastIndexOf('@') + 1));
  if (domain === null || followupIsFreeMailDomain(domain)) return true;
  return !internalDomains.some((own) => {
    const host = asciiDomain(own);
    return host !== null && host.includes('.') && !followupIsPublicSuffix(host) && underDomain(domain, host);
  });
}
