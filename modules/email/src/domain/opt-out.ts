// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic opt-out intent detection for verified email campaign replies (#9834).
// Strips quoted reply history and signatures first so quoted campaign footers ("Hủy đăng ký" / "Unsubscribe")
// never trigger false positives. Runs with zero AI / zero network egress.

export interface DeterministicOptOutResult {
  matched: boolean;
  rule: string | null;
  strippedBody: string;
}

const QUOTE_HEADER_SINGLE_LINE = [
  /^on\s+.{4,200}\bwrote:\s*$/i,
  /^vào\s+.{4,200}\s+đã viết:\s*$/i,
  /^-{2,}\s*(original message|forwarded message|thư gốc|tin nhắn gốc|thư được chuyển tiếp)\s*-{2,}\s*$/i,
  /^_{5,}\s*$/,
];

const FORWARD_HEADER_START = /^(from|từ):\s+.+/i;
const FORWARD_HEADER_FOLLOWUP = /^(sent|date|subject|to|ngày|tiêu đề|đến):\s+.+/i;
const REPLY_SUBJECT_PREFIX = /^\s*(re|fwd?|aw|trả lời|chuyển tiếp)\s*:/i;

// Strips quoted email history, forwarded blocks, and trailing RFC 3676 signatures so only the customer's
// new reply text is inspected by deterministic rules or the optional AI classifier.
export function stripQuotedEmailReply(body: string): string {
  const normalized = body.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const kept: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (QUOTE_HEADER_SINGLE_LINE.some((re) => re.test(trimmed))) {
      break;
    }

    // Two-line wrapped "On <date>, <name>\nwrote:" or "Vào <date>, <name>\nđã viết:"
    const nextTrimmed = (lines[i + 1] ?? '').trim();
    if (
      (/^(on|vào)\s+.+/i.test(trimmed) && /(wrote|đã viết):\s*$/i.test(nextTrimmed))
    ) {
      break;
    }

    // Outlook / webmail inline header block ("From: ... \n Sent: ...")
    if (FORWARD_HEADER_START.test(trimmed)) {
      const lookahead = lines.slice(i + 1, i + 4);
      if (lookahead.some((l) => FORWARD_HEADER_FOLLOWUP.test(l.trim()))) {
        break;
      }
    }

    // Standard RFC 3676 signature separator ("-- ") once we already have reply content.
    if (/^--\s*$/.test(line) && kept.some((l) => l.trim().length > 0)) {
      break;
    }

    // Skip inline quoted lines (`> ...`).
    if (/^\s*>/.test(line)) {
      continue;
    }

    kept.push(line);
  }

  return kept.join('\n').trim();
}

function foldForMatch(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const CLAUSE_NEGATION = /\b(dung\s+huy|khong\s+huy|khong\s+muon\s+huy|chua\s+muon\s+huy|khong\s+bo\s+dang\s+ky|do\s+not\s+unsubscribe|don\s+t\s+unsubscribe|dont\s+unsubscribe|not\s+unsubscribing|never\s+unsubscribe|do\s+not\s+opt\s+out|don\s+t\s+opt\s+out|do\s+not\s+remove|don\s+t\s+remove)\b/;

const NON_EMAIL_STOP_GUARD = /\b(ngung|dung)\s+gui\s+(hang|don|don\s+hang|buu|buu\s+kien|hoa\s+don|bao\s+gia|hop\s+dong|nham|sai)\b/;

const OPT_OUT_RULES: ReadonlyArray<{ code: string; pattern: RegExp; guard?: RegExp }> = [
  {
    code: 'vi_unsubscribe',
    pattern: /\b(huy|bo)\s+(dang\s+ky|nhan\s+(email|mail|tin|thu|thong\s+bao|quang\s+cao))\b/,
  },
  {
    code: 'vi_stop_sending_email',
    pattern: /\b(ngung|ngung\s+viec|dung)\s+(gui|nhan)\s+(them\s+)?(email|mail|thu|tin\s+quang\s+cao|quang\s+cao|nua|cho\s+(toi|minh|em|anh|chi|ben\s+minh|ben\s+toi|chung\s+toi))\b/,
  },
  {
    code: 'vi_stop_sending',
    pattern: /\b(ngung|dung)\s+gui\b/,
    guard: NON_EMAIL_STOP_GUARD,
  },
  {
    code: 'vi_no_more_emails',
    pattern: /\b(khong|ko|k)\s+muon\s+nhan\s+(them\s+)?(email|mail|thu|tin|quang\s+cao)\b/,
  },
  {
    code: 'vi_no_more_emails_direct',
    pattern: /\b(khong|ko|k)\s+nhan\s+(them\s+)?(email|mail|thu|tin|quang\s+cao)\s+(quang\s+cao\s+)?nua\b/,
  },
  {
    code: 'vi_remove_from_list',
    pattern: /\b(xoa|go|bo|loai)\s+(toi|minh|em|email|dia\s+chi|mail)?\s*(khoi|ra\s+khoi)\s+(danh\s+sach|list)\b/,
  },
  {
    code: 'vi_stop_spam',
    pattern: /\b(dung|khong|ngung)\s+spam\b/,
  },
  {
    code: 'en_unsubscribe',
    pattern: /\bunsubscribe(\s+me)?\b/,
  },
  {
    code: 'en_opt_out',
    pattern: /\bopt\s+out\b/,
  },
  {
    code: 'en_stop_sending',
    pattern: /\bstop\s+(emailing|sending|mailing|spamming)\b/,
  },
  {
    code: 'en_do_not_email',
    pattern: /\b(do\s+not|don\s+t|dont|never)\s+(email|mail|send(\s+me|\s+us)?\s+(any\s+)?(more\s+)?(emails?|mails?|messages?|newsletters?|promos?|promotions?))\b/,
  },
  {
    code: 'en_remove_from_list',
    pattern: /\b(remove|take|delete)\s+(me|my\s+email|this\s+email|us)\s+(from|off)\s+(your\s+|the\s+|this\s+)?(mailing\s+)?list\b/,
  },
  {
    code: 'en_no_more_emails',
    pattern: /\bno\s+more\s+(emails?|mails?|newsletters?|promotions?)\b/,
  },
  {
    code: 'en_stop_exact',
    pattern: /^stop$/,
  },
];

function matchClauses(text: string): string | null {
  const clauses = text.split(/[.!?\n;]+/);
  for (const rawClause of clauses) {
    const folded = foldForMatch(rawClause);
    if (!folded) continue;
    if (CLAUSE_NEGATION.test(folded)) continue;
    for (const rule of OPT_OUT_RULES) {
      if (rule.guard && rule.guard.test(folded)) continue;
      if (rule.pattern.test(folded)) return rule.code;
    }
  }
  return null;
}

// Runs deterministic Vietnamese and English opt-out detection on a campaign reply.
// Scans only the customer's unquoted reply body (falling back to a non-Re:/Fwd: subject only when the body is empty)
// so quoted campaign footers or campaign subjects never cause false positives.
export function detectDeterministicOptOut(subject: string | null | undefined, body: string): DeterministicOptOutResult {
  const strippedBody = stripQuotedEmailReply(body);
  if (strippedBody.length > 0) {
    const rule = matchClauses(strippedBody);
    return { matched: rule !== null, rule, strippedBody };
  }
  const cleanSubject = subject?.trim() ?? '';
  if (cleanSubject.length > 0 && !REPLY_SUBJECT_PREFIX.test(cleanSubject)) {
    const rule = matchClauses(cleanSubject);
    return { matched: rule !== null, rule, strippedBody };
  }
  return { matched: false, rule: null, strippedBody };
}
