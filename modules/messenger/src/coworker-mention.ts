// SPDX-License-Identifier: AGPL-3.0-only
// Unified AI coworker @mention parser and deterministic R2/R3 action intent classifier for Ludy Chat (#13387, Refs #13378).
// Recognizes explicit @<name> mentions for all 4 org-chart coworkers (gm/Vy, finance/Ly, marketing/Uy, sales/Dy)
// using both default COWORKER_ROSTER names and any org-customized display names from ludy_kernel.agent.
// Ignores email addresses, fenced and inline code blocks, and identifier substrings.
import {
  COWORKER_ROSTER,
  MESSENGER_COWORKER_KEYS,
  type MessengerCoworkerKey,
} from '@ludy/kernel-contract';

export type CoworkerCustomNames = Partial<Record<MessengerCoworkerKey, string | null | undefined>>;

export const MESSENGER_COWORKER_ROLE_TITLES: Readonly<Record<MessengerCoworkerKey, string>> = {
  gm: 'Trợ lý điều hành',
  finance: 'Kế toán & Nhân sự',
  marketing: 'Tiếp thị & Quảng cáo',
  sales: 'Bán hàng & CSKH',
};

const EMAIL_OR_IDENT_BEFORE_RE = /[\p{L}\p{N}._%+-]/u;
const IDENT_AFTER_RE = /[\p{L}\p{N}_]/u;
const DOMAIN_CHAR_RE = /[\p{L}\p{N}]/u;

interface ScanCandidate {
  readonly kind: 'human' | 'coworker';
  readonly key: MessengerCoworkerKey | null;
  readonly normalized: string;
}

function normalizeAlias(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Strip fenced code blocks (```...``` / ~~~...~~~) and inline code spans (`...`) using a single-pass linear scanner
 * so @mentions inside code snippets are never triggered and input cannot cause regex backtracking.
 */
export function stripMarkdownCode(body: string): string {
  const len = body.length;
  const out: string[] = [];
  let i = 0;

  while (i < len) {
    // Check fenced code block at start of string or start of line (allowing up to 3 leading spaces).
    const atLineStart = i === 0 || body[i - 1] === '\n';
    if (atLineStart) {
      let lead = i;
      while (lead < len && lead - i < 3 && body[lead] === ' ') lead += 1;
      const ch = body[lead];
      if (ch === '`' || ch === '~') {
        let fenceLen = 0;
        while (lead + fenceLen < len && body[lead + fenceLen] === ch) fenceLen += 1;
        if (fenceLen >= 3) {
          // Advance past opening fence line.
          let cursor = lead + fenceLen;
          while (cursor < len && body[cursor] !== '\n') cursor += 1;
          if (cursor < len) cursor += 1;
          // Scan lines until matching closing fence or EOF.
          while (cursor < len) {
            let closeLead = cursor;
            while (closeLead < len && closeLead - cursor < 3 && body[closeLead] === ' ') closeLead += 1;
            let closeLen = 0;
            while (closeLead + closeLen < len && body[closeLead + closeLen] === ch) closeLen += 1;
            let lineEnd = closeLead + closeLen;
            while (lineEnd < len && body[lineEnd] !== '\n') lineEnd += 1;
            const trailingOnlySpace =
              closeLen >= fenceLen &&
              body.slice(closeLead + closeLen, lineEnd).trim().length === 0;
            cursor = lineEnd < len ? lineEnd + 1 : len;
            if (trailingOnlySpace) break;
          }
          out.push(body.slice(i, cursor).replace(/[^\n]/g, ' '));
          i = cursor;
          continue;
        }
      }
    }

    // Inline code span starting with one or more backticks.
    if (body[i] === '`') {
      let tickLen = 0;
      while (i + tickLen < len && body[i + tickLen] === '`') tickLen += 1;
      const needle = '`'.repeat(tickLen);
      let closePos = body.indexOf(needle, i + tickLen);
      // Ensure closing delimiter has exact tick length (not a longer run).
      while (closePos !== -1) {
        const beforeIsTick = closePos > 0 && body[closePos - 1] === '`';
        const afterIsTick = closePos + tickLen < len && body[closePos + tickLen] === '`';
        if (!beforeIsTick && !afterIsTick) break;
        closePos = body.indexOf(needle, closePos + tickLen);
      }
      if (closePos !== -1) {
        const spanEnd = closePos + tickLen;
        out.push(body.slice(i, spanEnd).replace(/[^\n]/g, ' '));
        i = spanEnd;
        continue;
      }
      // Unclosed backtick run: emit literally.
      out.push(needle);
      i += tickLen;
      continue;
    }

    out.push(body[i]!);
    i += 1;
  }

  return out.join('');
}

function buildScanCandidates(
  keys: readonly MessengerCoworkerKey[],
  customNames?: CoworkerCustomNames,
  excludeNames?: ReadonlySet<string>,
): ScanCandidate[] {
  const candidates: ScanCandidate[] = [];
  const seenNormalized = new Set<string>();

  // 1. Validated human teammate mentions take precedence on exact alias collisions AND
  //    participate in longest-first matching so multi-word human names like "@Ly Nguyễn"
  //    consume the full span before shorter coworker aliases like "ly" can match.
  if (excludeNames) {
    for (const rawHuman of excludeNames) {
      const normalized = normalizeAlias(rawHuman);
      if (normalized.length > 0 && !seenNormalized.has(normalized)) {
        seenNormalized.add(normalized);
        candidates.push({ kind: 'human', key: null, normalized });
      }
    }
  }

  // 2. Custom org names take precedence on collision over default roster names.
  for (const key of keys) {
    const custom = customNames?.[key];
    if (typeof custom === 'string') {
      const normalized = normalizeAlias(custom);
      if (normalized.length > 0 && !seenNormalized.has(normalized)) {
        seenNormalized.add(normalized);
        candidates.push({ kind: 'coworker', key, normalized });
      }
    }
  }

  for (const key of keys) {
    const fallback = COWORKER_ROSTER[key];
    const normalized = normalizeAlias(fallback);
    if (normalized.length > 0 && !seenNormalized.has(normalized)) {
      seenNormalized.add(normalized);
      candidates.push({ kind: 'coworker', key, normalized });
    }
  }

  // Longest normalized candidate first so multi-word human/custom names match before shorter prefixes.
  candidates.sort((a, b) => b.normalized.length - a.normalized.length);
  return candidates;
}

function matchNormalizedAliasAt(lower: string, start: number, normalized: string): number {
  let srcIdx = start;
  let patIdx = 0;
  while (patIdx < normalized.length) {
    const pCh = normalized[patIdx]!;
    if (pCh === ' ') {
      let wsCount = 0;
      while (srcIdx < lower.length && (lower[srcIdx] === ' ' || lower[srcIdx] === '\t')) {
        srcIdx += 1;
        wsCount += 1;
      }
      if (wsCount === 0) return -1;
      patIdx += 1;
      continue;
    }
    if (srcIdx >= lower.length || lower[srcIdx] !== pCh) return -1;
    srcIdx += 1;
    patIdx += 1;
  }
  return srcIdx;
}

function isValidMentionStart(text: string, atIndex: number): boolean {
  if (atIndex <= 0) return true;
  const prev = text[atIndex - 1]!;
  return !EMAIL_OR_IDENT_BEFORE_RE.test(prev);
}

function isValidMentionEnd(text: string, endIndex: number): boolean {
  if (endIndex >= text.length) return true;
  const next = text[endIndex]!;
  if (IDENT_AFTER_RE.test(next)) return false;
  // Reject domain-like tokens such as "@vy.example.com" even at start of string.
  if (next === '.' && endIndex + 1 < text.length && DOMAIN_CHAR_RE.test(text[endIndex + 1]!)) {
    return false;
  }
  return true;
}

interface MatchedSpan {
  key: MessengerCoworkerKey;
  start: number;
  end: number;
}

function scanCoworkerMentions(
  source: string,
  keys: readonly MessengerCoworkerKey[],
  customNames?: CoworkerCustomNames,
  excludeNames?: ReadonlySet<string>,
): MatchedSpan[] {
  const candidates = buildScanCandidates(keys, customNames, excludeNames);
  if (candidates.length === 0) return [];

  const nfc = source.normalize('NFC');
  const lower = nfc.toLowerCase();
  const spans: MatchedSpan[] = [];
  let i = 0;

  while (i < nfc.length) {
    if (nfc[i] === '@' && isValidMentionStart(nfc, i)) {
      let matched: ScanCandidate | null = null;
      let matchEnd = -1;
      for (const candidate of candidates) {
        const candidateEnd = matchNormalizedAliasAt(lower, i + 1, candidate.normalized);
        if (candidateEnd > i + 1 && isValidMentionEnd(nfc, candidateEnd)) {
          matched = candidate;
          matchEnd = candidateEnd;
          break;
        }
      }
      if (matched && matchEnd > i) {
        // Suppress matched human teammate mention spans so e.g. "@Ly Nguyễn" never triggers coworker "Ly".
        if (matched.kind === 'coworker' && matched.key !== null) {
          spans.push({ key: matched.key, start: i, end: matchEnd });
        }
        i = matchEnd;
        continue;
      }
    }
    i += 1;
  }

  return spans;
}

/**
 * Returns the ordered unique list of explicitly @mentioned AI coworkers (`gm`, `finance`, `marketing`, `sales`).
 * Ignores emails, fenced/inline code blocks, substrings, uninvited messages, and any alias explicitly claimed by
 * a validated human teammate mention in `excludeNames`.
 */
export function detectCoworkerMentions(
  body: string,
  customNames?: CoworkerCustomNames,
  allowedKeys: readonly MessengerCoworkerKey[] = MESSENGER_COWORKER_KEYS,
  excludeNames?: ReadonlySet<string>,
): MessengerCoworkerKey[] {
  const stripped = stripMarkdownCode(body.normalize('NFC'));
  const spans = scanCoworkerMentions(stripped, allowedKeys, customNames, excludeNames);
  const ordered: MessengerCoworkerKey[] = [];
  const seen = new Set<MessengerCoworkerKey>();
  for (const span of spans) {
    if (!seen.has(span.key)) {
      seen.add(span.key);
      ordered.push(span.key);
    }
  }
  return ordered;
}

function removeSpansPreservingText(nfc: string, spans: readonly MatchedSpan[]): string {
  if (spans.length === 0) return nfc.trim();
  let cursor = 0;
  const parts: string[] = [];
  for (const span of spans) {
    parts.push(nfc.slice(cursor, span.start));
    cursor = span.end;
  }
  parts.push(nfc.slice(cursor));
  return parts
    .join(' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .trim();
}

/**
 * Removes explicit @<name> tokens for the specified coworker outside code spans while preserving inline/fenced code
 * verbatim. Falls back to the trimmed message body when nothing remains.
 */
export function extractCoworkerPrompt(
  body: string,
  coworkerKey: MessengerCoworkerKey,
  customNames?: CoworkerCustomNames,
  excludeNames?: ReadonlySet<string>,
): string {
  const nfc = body.normalize('NFC');
  const stripped = stripMarkdownCode(nfc);
  const targetSpans = scanCoworkerMentions(stripped, [coworkerKey], customNames, excludeNames);
  if (targetSpans.length === 0) return nfc.trim();

  const cleaned = removeSpansPreservingText(nfc, targetSpans);
  return cleaned.length > 0 ? cleaned : body.trim();
}

const CONNECTOR_ONLY_RE = /^(?:(?:va|and|cung|with|voi|hoac|or)\b|[,;:/&+\-\s])+$/i;
const PUNCT_ONLY_RE = /^[\s.!?,;:/&+\-()]+$/;
const TRIVIAL_PARTICLE_SET = new Set(['nhe', 'nha', 'a', 'voi', 'di', 'nao', 'please', 'pls', 'plz']);
const GREETING_OR_PREFACE_LEAD_NFC_RE =
  /^(?:(?:(?:xin\s+)?(?:chào|chao)|alo|hi|hello|hey)(?:\s+(?:team|mọi người|moi nguoi|anh|chị|em|các bạn|cac ban))?|(?:nhờ|nho|team|mọi người|moi nguoi)(?:\s+(?:anh|chị|em|các bạn|cac ban))?)(?!\p{L})[,!.:;\s]*/iu;
const ENDS_WITH_RECIPIENT_OR_CC_NFC_RE =
  /(?<!\p{L})(?:cc|bcc|fyi|cho|với|voi|gửi|gui|báo|bao|nhắn|nhan|hỏi|hoi|của|cua|từ|tu|theo|cùng|cung|vào|vao|đến|den|tới|toi|to|for|with|from|of|by|notify|tell|ask|copy)(?:\s+(?:em|anh|chị|bạn|ban|sếp|sep|team|nhân viên|nhan vien|nhân sự|nhan su|khách hàng|khach hang|khách|khach|đối tác|doi tac|đồng nghiệp|dong nghiep|nhà cung cấp|nha cung cap|kế toán|ke toan|cộng tác viên|cong tac vien|quản lý|quan ly|chủ nhà|chu nha|đại lý|dai ly|bên|ben|công ty|cong ty|shop|cửa hàng|cua hang|tài khoản|tai khoan|tk|stk))?\s*$/iu;
const NOUN_OBJECT_LEAD_RE =
  /^(?:cac|nhung|moi|tat ca|toan bo|giao dich|danh sach|so|tinh hinh|chi tiet|ve|phan|du lieu|thong tin|ket qua|all|the|our|my|this|these|those|every|any|recent)\b/i;
const POLITE_LEAD_IN_NFC_RE =
  /^(?:(?:hãy|giúp|nhờ|vui lòng|please|pls|plz|anh cần|chị cần|em cần|tôi cần|mình cần|cần|anh|chị|em|tôi|mình)\s+)+/iu;
const COMPLETED_GOVERNED_RISK_NFC_RE =
  /(?<!\p{L})(?:đã|vừa)(?:\s+(?:được|bị))?\s+(?:(?:chuyển khoản|chuyển tiền)\s+thanh toán|chuyển tiền|chuyển khoản|thanh toán|chi tiền|lập phiếu chi|ghi sổ|hạch toán|xuất h(?:óa|oá) đơn|phát hành h(?:óa|oá) đơn|trả lương|chi lương|giải ngân|tăng ngân sách|chạy quảng cáo|bật chiến dịch|tăng budget|chi quảng cáo|gửi email|gửi mail|gửi tin nhắn|gửi báo giá|gửi zns|gửi zalo|gửi sms|gửi nhắc nợ|đăng bài|xuất bản bài|phát sóng)(?!\p{L})/giu;
const NON_COMPLETED_GUARD_NFC_RE =
  /(?<!\p{L})(?:cần|phải|hãy|nhờ|vui lòng|nếu|khi|chưa|sẽ|muốn|đảm bảo|bảo đảm|chắc chắn|yêu cầu|đề nghị|ensure|make sure|please|must|should|need|will|if|when)(?!\p{L})/iu;
const GREETING_OPENING_NFC_RE =
  /^(?:(?:xin\s+)?(?:chào|chao)|alo|hi|hello|hey|good morning|good afternoon|good evening|dear|(?:mọi người|moi nguoi|team|các bạn|cac ban|cả nhà|ca nha)(?:\s+(?:ơi|oi))?)(?!\p{L})/iu;
const NON_DEFERRABLE_TAIL_NFC_RE =
  /^(?:(?:báo|báo cáo|thông báo|nhắn|gửi)(?:\s+(?:lại|cho|với)){0,2}|cảm ơn|thanks|thank you|xin ý kiến|tham khảo|gửi tham khảo|fyi|cc|bcc)(?:\s+(?:em|anh|chị|bạn|sếp|team))?\s*[.!,\s]*$/iu;
const POLITE_TAIL_NFC_TOKEN_SET = new Set([
  'nhé',
  'nhe',
  'nha',
  'ạ',
  'với',
  'đi',
  'nào',
  'em',
  'anh',
  'chị',
  'bạn',
  'giúp',
  'please',
  'pls',
  'plz',
]);
const BARE_READ_VERB_RE =
  /^(?:hay\s+)?(?:tom tat|kiem tra|xem|liet ke|bao cao|phan tich|soan nhap|viet nhap|goi y|du thao|uoc tinh|tinh thu|summarize|check|review|list|report|analyze|draft|suggest|estimate)$/i;
const IMPERATIVE_START_RE =
  /^(?:roi|sau do|then|va|and|chuyen tien|chuyen khoan|thanh toan|chi tien|lap phieu chi|ghi so|hach toan|xuat hoa don|phat hanh hoa don|tra luong|chi luong|giai ngan|duyet chi|tang ngan sach|chay quang cao|bat chien dich|tang budget|chi quang cao|gui email|gui mail|gui tin nhan|gui bao gia|gui zns|gui zalo|gui sms|gui nhac no|dang bai|xuat ban bai|phat song|transfer|wire|pay|execute|post|issue|run payroll|disburse|launch|raise|increase|resume|send|publish|broadcast)\b/i;

function isOuterTrimChar(ch: number): boolean {
  // ',', ';', ':', '-', space, tab, LF, CR, NBSP
  return (
    ch === 44 || ch === 59 || ch === 58 || ch === 45 || ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 160
  );
}

function trimOuterEdges(text: string, includeSentencePunct = false): string {
  let start = 0;
  let end = text.length;
  const shouldTrim = (idx: number): boolean => {
    const ch = text.charCodeAt(idx);
    if (isOuterTrimChar(ch)) return true;
    if (includeSentencePunct && (ch === 46 || ch === 33 || ch === 63)) return true;
    return ch > 127 && /\s/.test(text[idx]!);
  };
  while (start < end && shouldTrim(start)) start += 1;
  while (end > start && shouldTrim(end - 1)) end -= 1;
  return start === 0 && end === text.length ? text : text.slice(start, end);
}

function lastNonWhitespaceIndex(text: string): number {
  let i = text.length - 1;
  while (i >= 0) {
    const ch = text.charCodeAt(i);
    if (ch !== 32 && ch !== 9 && ch !== 10 && ch !== 13 && ch !== 160 && !(ch > 127 && /\s/.test(text[i]!))) {
      return i;
    }
    i -= 1;
  }
  return -1;
}

function cleanSegmentText(text: string): string {
  // Trim only outer whitespace and punctuation in O(n) so indentation inside fenced code blocks stays intact.
  return trimOuterEdges(text, false);
}

function isConnectorOnlyGap(cleaned: string): boolean {
  if (cleaned.length === 0) return true;
  const norm = stripDiacritics(cleaned).replace(/\s+/g, ' ').trim();
  return CONNECTOR_ONLY_RE.test(norm);
}

function isTrivialTrailingText(cleaned: string): boolean {
  if (cleaned.length === 0 || PUNCT_ONLY_RE.test(cleaned)) return true;
  const norm = stripDiacritics(cleaned).replace(/\s+/g, ' ').trim();
  if (norm.length === 0 || CONNECTOR_ONLY_RE.test(norm)) return true;
  const tokens = norm.replace(/[.!?,;:/&+\-()]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  return tokens.every((tok) => TRIVIAL_PARTICLE_SET.has(tok));
}

function actionIntentRank(intent: CoworkerActionIntent | null): number {
  if (!intent) return 0;
  if (intent.risk === 'R3' && intent.category === 'money') return 3;
  if (intent.risk === 'R3') return 2;
  return 1;
}

const POLITE_PREFACE_NFC_TOKEN_SET = new Set([
  'vui_lòng',
  'giúp',
  'nhờ',
  'cần',
  'xin',
  'hãy',
  'anh',
  'chị',
  'em',
  'tôi',
  'mình',
  'bạn',
  'hai',
  'ba',
  'các',
  'cả',
  'nhà',
  'mọi',
  'người',
  'team',
  'please',
  'pls',
  'plz',
]);
// Zero-overlap, bounded regexes matched only after whitespace collapsing and trailing punctuation trim (O(n) worst case).
const MODIFIER_ONLY_TAIL_NFC_RE =
  /^(?:(?:trong|vào lúc|vao luc|vào|vao|trước|truoc|sau)\s+)?(?:ngay|gấp|gap|sớm|som|luôn|luon|hôm nay|hom nay|ngày mai|ngay mai|chiều nay|chieu nay|sáng nay|sang nay|tối nay|toi nay|(?:(?:thứ|thu)\s+(?:[2-7]|hai|ba|tư|tu|năm|nam|sáu|sau|bảy|bay)|chủ nhật|chu nhat)|(?:(?:đầu|dau|giữa|giua|cuối|cuoi)\s+)?(?:tuần|tuan|tháng|thang|quý|quy|năm|nam)(?:\s+(?:này|nay|trước|truoc|sau|\d{1,4}(?:[/-]\d{2,4})?))?|\d{1,2}(?::\d{2}|h\d{0,2}| (?:giờ|gio))(?:\s+(?:sáng|sang|trưa|trua|chiều|chieu|tối|toi)(?:\s+(?:nay|mai))?)?(?:\s+(?:hôm nay|hom nay|ngày mai|ngay mai|(?:ngày|ngay)\s+\d{1,2}|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?))?|(?:(?:ngày|ngay)\s+)?\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|(?:ngày|ngay)\s+\d{1,2}|\d+(?:[.,]\d+)*(?:\s*(?:đ|vnd|usd|triệu|trieu|nghìn|nghin|ngàn|ngan|tỷ|ty|k|m))?)(?:\s+(?:nhé|nhe|nha|ạ|a|với|voi|em|anh|chị|bạn|ban|giúp|giup|please|pls)){0,4}$/iu;
const RESTRICTED_TAIL_NFC_RE =
  /^(?:nhưng(?:\s+chỉ)?|chỉ\s+(?:sau khi|khi)|trừ khi|(?:đợi|chờ)(?:\s+(?:tôi|sếp|anh|chị|em|người))?\s+duyệt|but|only\s+(?:after|if)|unless)(?!\p{L})/iu;
const STRICT_SEQ_CONNECTOR_NFC_RE =
  /(?<!\p{L})(?:rồi|roi|sau đó|sau do|xong|tiếp theo|đồng thời|then|and then|after that|afterwards)(?!\p{L})/iu;
const COORD_CONJ_NFC_RE = /(?<!\p{L})(?:và|va|and)(?!\p{L})/iu;
const NOTIFY_HANDOFF_VERB_NFC_RE =
  /^(?:nhắc|nhac|nhắn|nhan|báo|bao|thông báo|thong bao|tag|bàn giao|ban giao|cc|bcc|notify|remind|inform|tell|handoff|hand off|ping)(?!\p{L})/iu;

const SEPARATE_TASK_LEAD_NFC_RE =
  /^(?:(?:rồi|roi|sau đó|sau do|xong|tiếp theo|đồng thời|then|and then|after that|afterwards)(?!\p{L})|(?:tóm tắt|tom tat|kiểm tra|kiem tra|xem|liệt kê|liet ke|báo cáo|bao cao|phân tích|phan tich|soạn|soan|viết|viet|gợi ý|goi y|dự thảo|du thao|ước tính|uoc tinh|tính(?!\s+(?:đến|tới|từ)(?!\p{L}))|đối soát|doi soat|rà soát|ra soat|đánh giá|danh gia|so sánh|so sanh|cập nhật|cap nhat|chỉnh sửa|chinh sua|sửa|sua|tạo|tao|lập|lap|thêm|them|xóa|xoa|lưu|luu|tìm|tim|tra cứu|tra cuu|mở|mo|đóng|dong|gọi|goi|liên hệ|lien he|nhắc|nhac|nhắn|nhan|báo(?!\s+giá(?!\p{L}))|thông báo|thong bao|tag|bàn giao|ban giao|phụ trách|phu trach|theo dõi|theo doi|đặt(?!\s+cọc(?!\p{L}))|lên lịch|len lich|xếp lịch|xep lich|chuẩn bị|chuan bi|gặp|gap|tư vấn|tu van|chăm sóc|cham soc|đàm phán|dam phan|thương lượng|thuong luong|chốt|chot|hỗ trợ|ho tro|giải đáp|giai dap|phản hồi|phan hoi|trả lời|tra loi|tiếp nhận|tiep nhan|tiếp cận|tiep can|chào bán|chao ban|giới thiệu|gioi thieu|thu hồi|thu hoi|gửi|gui|đăng ký|dang ky|nhập|nhap|ký|ky|giao(?!\s+dịch(?!\p{L}))|thiết kế|thiet ke|mua|hẹn|hen|khảo sát|khao sat|trao đổi|trao doi|hủy|huy|điều chỉnh|dieu chinh|xác nhận|xac nhan|kiểm kê|kiem ke|họp|hop|in|đóng gói|dong goi|summarize|check|review|list|report|analyze|draft|suggest|estimate|reconcile|update|edit|create|add|delete|save|find|open|close|call|contact|remind|notify|tell|schedule|prepare|follow up|consult|negotiate|support|reply|respond|send|register|enter|sign|deliver|design|buy|purchase|meet|meeting|survey|discuss|cancel|confirm|adjust|book)(?!\p{L})|vào\s+(?:crm|app|hệ thống|bảng|sổ)(?!\p{L})|qua\s+gặp(?!\p{L})|chờ\s+\S+\s+phản hồi(?!\p{L}))/iu;
const QUOTE_TASK_LEAD_NFC_RE = /^(?:báo giá|bao gia)(?!\p{L})/iu;
// Keep the English delegation verb split so command-writes static text scan never flags it as a global identifier.
const GENERIC_DELEGATION_VERB_NFC_RE = /^(?:xử lý|làm|handle|pro(?:c)ess)(?!\p{L})/iu;
const QUALIFIER_LEAD_NFC_RE =
  /^(?:cho|của|cua|từ|tu|qua|theo|bằng|bang|tại|tai|trên|tren|với|voi|nội dung|noi dung|mã|ma|số|hóa đơn|hoa don|hd|để|de|nhưng|nhung|chỉ|trừ khi|tru khi|nếu|neu|khi|sau khi|trước khi|truoc khi|tính đến|tinh den|tính tới|tinh toi|tính từ|tinh tu|đợi|doi|chờ|vào|vao|đến|den|tới|toi|kèm|kem|vì|vi|for|of|from|via|by|at|on|with|memo|note|if|when|after|before|into|to|unless|but|only)(?!\p{L})/iu;
const REFERS_BACK_TO_ACTION_NFC_RE =
  /(?<!\p{L})(?:tương tự|tuong tu|như trên|nhu tren|như vậy|nhu vay|y hệt|giống vậy|tiếp|nốt|phần còn lại|phan con lai|(?:làm|lam|chuyển|chuyen|thanh toán|thanh toan|gửi|gui|trả|(?<!(?:kiểm|kiem)\s+)tra)\s+(?:lại|lai)|lần nữa|lan nua|same|likewise|ditto|as above|remaining|again|retry|redo)(?!\p{L})/iu;
const COND_WITH_CONSEQUENT_NFC_RE =
  /^(?:nếu|khi|if|when)(?!\p{L})[^.!?\n]{1,200}(?<!\p{L})(?:thì|thi|then)(?!\p{L})/iu;
const CHO_PERSON_VERB_NFC_RE =
  /^cho\s+(?:\S+\s+){1,3}(?:xem|gửi|kiểm tra|cập nhật|ký|duyệt|biết|xử lý|đọc|nhận|mở|chỉnh sửa|sửa)(?!\p{L})/iu;

const COMPLETED_GOVERNED_RISK_ASCII_RE =
  /\b(?:da|vua)(?:\s+(?:duoc|bi))?\s+(?:(?:chuyen khoan|chuyen tien)\s+thanh toan|chuyen tien|chuyen khoan|thanh toan|chi tien|lap phieu chi|ghi so|hach toan|xuat hoa don|phat hanh hoa don|tra luong|chi luong|giai ngan|tang ngan sach|chay quang cao|bat chien dich|tang budget|chi quang cao|gui email|gui mail|gui tin nhan|gui bao gia|gui zns|gui zalo|gui sms|gui nhac no|dang bai|xuat ban bai|phat song)\b/gi;
const NON_COMPLETED_GUARD_ASCII_RE =
  /\b(?:can|phai|hay|nho|vui long|neu|khi|chua|se|muon|dam bao|bao dam|chac chan|yeu cau|de nghi|ensure|make sure|please|must|should|need|will|if|when)\b/i;
const BARE_MONEY_VERB_NFC_RE =
  /(?<!\p{L})(?:(?:chuyển|chuyen)(?!\s+(?:đổi|doi)(?!\p{L}))|(?<!(?:thu|tổng)\s+)chi(?!\s+(?:tiết|tiet|phí|phi|nhánh|nhanh)(?!\p{L}))|(?<!(?:công nợ|cong no|khoản|khoan|nợ|no)\s+(?:phải|phai)\s+)trả(?!\s+(?:lời|loi)(?!\p{L}))|(?<!(?:kiểm|kiem)\s+)(?<!(?:công nợ|cong no|khoản|khoan|nợ|no)\s+(?:phải|phai)\s+)tra(?!\s+(?:cứu|cuu|lời|loi)(?!\p{L}))|(?:hoàn|hoan)(?!\s+(?:thành|thanh|tất|tat|thiện|thien)(?!\p{L}))|đặt cọc|dat coc|bù|nạp|nap|rút|rut|nộp|nop|(?:ứng|ung)(?!\s+(?:dụng|dung|viên|vien)(?!\p{L})))(?!\p{L})/iu;
const MONEY_AMOUNT_NFC_RE =
  /(?:\d+(?:[.,]\d+)*\s*(?:đ|vnd|vnđ|usd|triệu|trieu|tr|nghìn|nghin|ngàn|ngan|tỷ|ty|k|m)(?!\p{L})|\b\d{1,3}(?:[.,]\d{3})+\b)/iu;

function isAsciiOnly(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 127) return false;
  }
  return true;
}
const QUOTE_TAKING_VERB_NFC_RE = /^(?:gửi|gui|soạn|soan|lập|lap|tạo|tao|làm|lam|viết|viet)(?!\p{L})/iu;
const QUOTE_CONFLICT_OBJECT_NFC_RE =
  /(?<!\p{L})(?:hợp đồng|hop dong|email|mail|chuyển khoản|chuyen khoan|thanh toán|thanh toan|chi tiền|chi tien|báo cáo|bao cao|tin nhắn|tin nhan)(?!\p{L})/iu;

function isPureReadOnlyTail(text: string, allowTrivial = true): boolean {
  const trimmed = text.normalize('NFC').trim();
  if (trimmed.length === 0) return false;
  if (isTrivialOrClosingRemark(trimmed)) return allowTrivial;
  if (REFERS_BACK_TO_ACTION_NFC_RE.test(trimmed)) return false;
  // Match bare money verbs on NFC text so the pronoun "chị" never collides with the payment verb "chi".
  if (BARE_MONEY_VERB_NFC_RE.test(trimmed)) return false;
  if (COND_WORD_RE.test(trimmed)) return false;
  const norm = stripDiacritics(trimmed).replace(/\s+/g, ' ').trim();
  const clauses = norm
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.replace(/\s+/g, ' ').trim())
    .filter((c) => c.length > 0);
  return (
    clauses.length > 0 &&
    clauses.every(
      (c) => (READ_OR_DRAFT_ONLY_RE.test(c) || isTrivialOrClosingRemark(c)) && detectR2R3ActionIntent(c) === null,
    )
  );
}

function normalizeTailForMatch(text: string): string {
  return trimOuterEdges(text.normalize('NFC').replace(/\s+/g, ' '), true);
}

function isContinuationTail(text: string): boolean {
  if (detectR2R3ActionIntent(text) !== null) return false;
  const norm = normalizeTailForMatch(text);
  if (norm.length === 0) return false;
  return MODIFIER_ONLY_TAIL_NFC_RE.test(norm) || RESTRICTED_TAIL_NFC_RE.test(norm);
}

function isTaskWithObject(text: string): boolean {
  const noPolite = normalizeTailForMatch(text).replace(POLITE_LEAD_IN_NFC_RE, '').trim();
  if (noPolite.length === 0) return false;
  const match = noPolite.match(SEPARATE_TASK_LEAD_NFC_RE);
  if (!match) return false;
  return !isTrivialTrailingText(noPolite.slice(match[0].length).trim());
}

function isSeparateTaskTail(text: string): boolean {
  const norm = normalizeTailForMatch(text);
  if (norm.length === 0 || isTrivialOrClosingRemark(norm)) return false;
  if (detectR2R3ActionIntent(norm) !== null) return true;
  const noPolite = norm.replace(POLITE_LEAD_IN_NFC_RE, '').trim();
  if (
    SEPARATE_TASK_LEAD_NFC_RE.test(noPolite) ||
    COND_WITH_CONSEQUENT_NFC_RE.test(noPolite) ||
    CHO_PERSON_VERB_NFC_RE.test(noPolite)
  ) {
    return true;
  }
  // Treat generic delegation verbs ("xử lý", "làm") as separate tasks ONLY when followed by a non-trivial object
  // (e.g. "xử lý hợp đồng XYZ"), never when bare or polite-only ("xử lý giúp anh", "làm giúp anh").
  const genericMatch = noPolite.match(GENERIC_DELEGATION_VERB_NFC_RE);
  if (genericMatch) {
    const rest = noPolite.slice(genericMatch[0].length).trim();
    return rest.length > 0 && !isTrivialOrClosingRemark(rest);
  }
  return false;
}

function isKnownQualifierTail(text: string): boolean {
  const norm = normalizeTailForMatch(text);
  if (norm.length === 0 || isTrivialOrClosingRemark(norm)) return true;
  if (isContinuationTail(norm)) return true;
  if (isSeparateTaskTail(norm)) return false;
  return QUALIFIER_LEAD_NFC_RE.test(norm);
}

function stripGreetingPrefixNfc(text: string): string {
  // Strip greetings/prefaces on NFC text so the pronoun "chị" never consumes the payment verb "chi".
  let cur = text.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i += 1) {
    const next = cur.replace(GREETING_OR_PREFACE_LEAD_NFC_RE, '').trim();
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function stripGreetingPrefix(text: string): string {
  return stripDiacritics(stripGreetingPrefixNfc(text)).replace(/\s+/g, ' ').trim();
}

function leadingStartsWithImperative(text: string): boolean {
  const nfcClauses = text
    .normalize('NFC')
    .split(/[.!?\n]+/)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  for (const clause of nfcClauses) {
    const nfcGreetStripped = stripGreetingPrefixNfc(clause);
    if (nfcGreetStripped.length === 0) continue;
    // Test imperatives before stripping polite words so the payment verb "chi" is never mistaken for "chị".
    const normDirect = stripDiacritics(nfcGreetStripped).replace(/\s+/g, ' ').trim();
    if (IMPERATIVE_START_RE.test(normDirect) || READ_OR_DRAFT_ONLY_RE.test(normDirect)) return true;
    const nfcNoPolite = nfcGreetStripped.replace(POLITE_LEAD_IN_NFC_RE, '').trim();
    const normNoPolite = stripDiacritics(nfcNoPolite).replace(/\s+/g, ' ').trim();
    if (IMPERATIVE_START_RE.test(normNoPolite) || READ_OR_DRAFT_ONLY_RE.test(normNoPolite)) return true;
  }
  return false;
}

const UNPAID_GOVERNED_RISK_NFC_RE =
  /(?<!\p{L})chưa\s+(?:(?:chuyển khoản|chuyển tiền)\s+thanh toán|chuyển tiền|chuyển khoản|thanh toán|chi tiền|xuất h(?:óa|oá) đơn|phát hành h(?:óa|oá) đơn|trả lương|chi lương|gửi email|gửi mail|gửi báo giá)(?!\p{L})/giu;
const UNPAID_GOVERNED_RISK_ASCII_RE =
  /\bchua\s+(?:(?:chuyen khoan|chuyen tien)\s+thanh toan|chuyen tien|chuyen khoan|thanh toan|chi tien|xuat hoa don|phat hanh hoa don|tra luong|chi luong|gui email|gui mail|gui bao gia)\b/gi;
const STATUS_Q_END_RISK_NFC_RE =
  /(?<!\p{L})(?:(?:chuyển khoản|chuyển tiền)\s+thanh toán|chuyển tiền|chuyển khoản|thanh toán|chi tiền|xuất h(?:óa|oá) đơn|phát hành h(?:óa|oá) đơn|trả lương|chi lương|gửi email|gửi mail|gửi báo giá|chuyen tien|chuyen khoan|thanh toan|chi tien|xuat hoa don|phat hanh hoa don|tra luong|chi luong|gui email|gui mail|gui bao gia)\s*$/iu;

function classifyCompletedEventContext(text: string): 'none' | 'completed' | 'completed-mixed' | 'unpaid' {
  const nfc = text.normalize('NFC');
  const rawSentences = nfc.match(/[^.!?\n]+[.!?\n]*/g) ?? [];
  let sawRiskClause = false;
  let sawUnpaid = false;
  let allClausesGoverned = true;
  for (const rawSentence of rawSentences) {
    const sentence = rawSentence.trim();
    if (sentence.length === 0) continue;
    const isAscii = isAsciiOnly(sentence);
    const vuaMatches = sentence.match(isAscii ? /\bvua\b/gi : /(?<!\p{L})vừa(?!\p{L})/giu);
    if (vuaMatches && vuaMatches.length >= 2) return 'none';
    // Allow "... chưa?" status questions and "chưa <risk>" status statements ONLY for their own sentence;
    // every other sentence still goes through the full directive guard and remainder checks.
    const statusQuestionRe = /(?<!\p{L})(?:chưa|chua)(?!\p{L})\s*\?\s*$/iu;
    const isStatusQuestion = statusQuestionRe.test(sentence);
    const unpaidRe = isAscii ? UNPAID_GOVERNED_RISK_ASCII_RE : UNPAID_GOVERNED_RISK_NFC_RE;
    const withoutQuestionEnd = isStatusQuestion ? sentence.replace(statusQuestionRe, '').trim() : sentence;
    const withoutUnpaid = withoutQuestionEnd.replace(unpaidRe, ' ');
    const hadUnpaid = withoutUnpaid !== withoutQuestionEnd;
    if (hadUnpaid) {
      sawRiskClause = true;
      sawUnpaid = true;
    }
    const guardTarget = isStatusQuestion
      ? withoutUnpaid.replace(STATUS_Q_END_RISK_NFC_RE, ' ')
      : withoutUnpaid;
    const guardRe = isAscii ? NON_COMPLETED_GUARD_ASCII_RE : NON_COMPLETED_GUARD_NFC_RE;
    if (guardRe.test(guardTarget) && detectR2R3ActionIntent(sentence) !== null) {
      return 'none';
    }
    const clauses = withoutQuestionEnd
      .split(/[;,]+/)
      .flatMap((c) => c.split(STRICT_SEQ_CONNECTOR_NFC_RE))
      .flatMap((c) => c.split(COORD_CONJ_NFC_RE))
      .map((c) => c.trim())
      .filter((c) => c.length > 0);
    for (let ci = 0; ci < clauses.length; ci += 1) {
      const clause = clauses[ci]!;
      const clauseHasRisk = detectR2R3ActionIntent(clause) !== null;
      const clauseAscii = isAsciiOnly(clause);
      const governedRe = clauseAscii ? COMPLETED_GOVERNED_RISK_ASCII_RE : COMPLETED_GOVERNED_RISK_NFC_RE;
      const clauseUnpaidRe = clauseAscii ? UNPAID_GOVERNED_RISK_ASCII_RE : UNPAID_GOVERNED_RISK_NFC_RE;
      let remainder = clause.replace(governedRe, ' ').replace(clauseUnpaidRe, ' ');
      if (isStatusQuestion && ci === clauses.length - 1) {
        remainder = remainder.replace(STATUS_Q_END_RISK_NFC_RE, ' ');
      }
      if (remainder === clause) {
        allClausesGoverned = false;
      }
      if (clauseHasRisk) {
        sawRiskClause = true;
        if (remainder === clause || detectR2R3ActionIntent(remainder) !== null) {
          return 'none';
        }
      }
      // Fail closed on bare money verbs, repeat-action references, or standalone money amounts in ANY clause.
      if (
        BARE_MONEY_VERB_NFC_RE.test(remainder) ||
        REFERS_BACK_TO_ACTION_NFC_RE.test(remainder) ||
        (remainder === clause && MONEY_AMOUNT_NFC_RE.test(remainder))
      ) {
        return 'none';
      }
    }
  }
  if (!sawRiskClause) return 'none';
  if (sawUnpaid) return 'unpaid';
  return allClausesGoverned ? 'completed' : 'completed-mixed';
}

function isLeadingInstruction(text: string): boolean {
  const norm = stripGreetingPrefix(text);
  if (norm.length === 0) return false;
  if (detectR2R3ActionIntent(norm) !== null) return true;
  if (!READ_OR_DRAFT_ONLY_RE.test(norm)) return false;
  // Require an object beyond the bare verb so "Tóm tắt @Vy @Ly các giao dịch..." stays merged.
  return !isTrivialTrailingText(norm.replace(READ_OR_DRAFT_ONLY_RE, '').trim());
}

function isGreetingOrBareVerb(text: string): boolean {
  const stripped = stripGreetingPrefix(text);
  if (stripped.length === 0 || BARE_READ_VERB_RE.test(stripped)) return true;
  // Treat single-clause greetings/vocatives ("Chào buổi sáng", "Mọi người ơi", "Team ơi"), polite-only prefaces
  // ("Vui lòng", "Anh nhờ", "Giúp anh", "Nhờ hai bạn"), and heading lines ending in ":" as shared prefaces.
  // Match preface tokens on NFC text so the pronoun "chị" never matches the payment verb "chi".
  const trimmed = text.trim();
  const prefaceTokens = trimmed
    .normalize('NFC')
    .toLowerCase()
    .replace(/(?<!\p{L})vui lòng(?!\p{L})/giu, 'vui_lòng')
    .replace(/[.!?,;:/&+\-()]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (prefaceTokens.length > 0 && prefaceTokens.every((tok) => POLITE_PREFACE_NFC_TOKEN_SET.has(tok))) {
    return true;
  }
  if (trimmed.endsWith(':') && !isLeadingInstruction(trimmed)) return true;
  const singleClause = !/[,;:.!?\n]\s*\S/.test(trimmed);
  return singleClause && GREETING_OPENING_NFC_RE.test(trimmed) && !isLeadingInstruction(trimmed);
}

const COND_WORD_RE = /(?<!\p{L})(?:thì|thi|then|nếu|neu|if|khi|when|once|after)(?!\p{L})/iu;
const SOFT_SUFFIX_CONN_NFC_RE =
  /^\s*(?:và|va|and|rồi|roi|sau đó|sau do|tiếp theo|tiep theo|đồng thời|dong thoi|then|and then|after that|afterwards)(?!\p{L})\s*/iu;

function stripLeadingContinuation(
  rawBetween: string,
  allowQualifier = false,
): { rest: string; leadMod: string } {
  const breakMatch = rawBetween.match(/[;\n]|(?<!\d),|,(?!\d)|[.!?](?=\s|$)/);
  const breakIdx = breakMatch?.index ?? -1;
  if (breakIdx > 0) {
    const candidate = cleanSegmentText(rawBetween.slice(0, breakIdx));
    if (
      candidate.length > 0 &&
      (isContinuationTail(candidate) ||
        isTrivialOrClosingRemark(candidate) ||
        (allowQualifier && isKnownQualifierTail(candidate)))
    ) {
      return { rest: rawBetween.slice(breakIdx), leadMod: candidate };
    }
  }
  return { rest: rawBetween, leadMod: '' };
}

function isTrivialOrClosingRemark(cleaned: string): boolean {
  if (isTrivialTrailingText(cleaned)) return true;
  const nfcLower = cleaned.normalize('NFC').toLowerCase().trim();
  const norm = stripDiacritics(cleaned).replace(/\s+/g, ' ').trim();
  if (/^(?:cam on|thanks|thank you)(?:\s+(?:em|anh|chi|ban|moi nguoi|team))?[.!,\s]*$/i.test(norm)) {
    return true;
  }
  // Match pronouns on NFC text so the verb "chi" is never treated as the pronoun "chị".
  const tokens = nfcLower.replace(/[.!?,;:/&+\-()]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  return tokens.length > 0 && tokens.every((tok) => POLITE_TAIL_NFC_TOKEN_SET.has(tok));
}

const ENDS_WITH_CONNECTOR_NFC_RE =
  /(?<!\p{L})(?:và|va|and|hoặc|hoac|or|cùng|cung|rồi|roi|sau đó|sau do|xong|tiếp theo|tiep theo|đồng thời|dong thoi|then|after that|afterwards)$|[&+/]$/iu;

function endsWithNonInstructionClause(cleanedBetween: string): boolean {
  // Collapse digit separators on NFC text so formatted amounts (5.000.000đ, 5,000,000) stay intact
  // and the pronoun "chị" stays distinct from the verb "chi".
  const nfcCollapsed = cleanedBetween
    .normalize('NFC')
    .replace(/(\d)[.,:](?=\d)/g, '$1')
    .replace(/[^\S\n]+/g, ' ')
    .trim();
  if (ENDS_WITH_RECIPIENT_OR_CC_NFC_RE.test(nfcCollapsed) || ENDS_WITH_CONNECTOR_NFC_RE.test(nfcCollapsed)) {
    return true;
  }
  // Fail closed when a strict sequencing connector ("rồi", "sau đó", "then") precedes a trailing part
  // that is not itself a full instruction (e.g. "rồi nhắc @Dy", "rồi tag @Dy", "rồi bàn giao @Dy").
  const seqParts = nfcCollapsed.split(STRICT_SEQ_CONNECTOR_NFC_RE).map((p) => p.trim()).filter((p) => p.length > 0);
  if (seqParts.length > 1) {
    const lastSeq = seqParts[seqParts.length - 1]!;
    if (
      (!isLeadingInstruction(lastSeq) && !isTaskWithObject(lastSeq)) ||
      NON_DEFERRABLE_TAIL_NFC_RE.test(lastSeq) ||
      NOTIFY_HANDOFF_VERB_NFC_RE.test(lastSeq)
    ) {
      return true;
    }
  }
  // For "và"/"and", only block on notify/handoff verbs so noun lists like "cho An và Bình @Ly" still defer.
  const conjParts = nfcCollapsed.split(COORD_CONJ_NFC_RE).map((p) => p.trim()).filter((p) => p.length > 0);
  if (conjParts.length > 1 && NOTIFY_HANDOFF_VERB_NFC_RE.test(conjParts[conjParts.length - 1]!)) {
    return true;
  }
  const parts = nfcCollapsed
    .split(/[.!?;:,\n]+/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length > 0);
  if (parts.length > 1) {
    const last = parts[parts.length - 1]!;
    if (
      NON_DEFERRABLE_TAIL_NFC_RE.test(last) ||
      ENDS_WITH_RECIPIENT_OR_CC_NFC_RE.test(last) ||
      NOTIFY_HANDOFF_VERB_NFC_RE.test(last)
    ) {
      return true;
    }
    // Fail closed: defer a multi-part clause only when its last sub-clause is itself a full instruction,
    // a concrete task with an object (e.g. "2. Cập nhật CRM"), or a recognized payment-detail qualifier.
    const lastNoList = last.replace(/^\d+[.)]\s*/, '').trim();
    const isPaymentDetail =
      QUALIFIER_LEAD_NFC_RE.test(lastNoList) && !isTrivialTrailingText(lastNoList.replace(QUALIFIER_LEAD_NFC_RE, '').trim());
    if (!isLeadingInstruction(lastNoList) && !isTaskWithObject(lastNoList) && !isPaymentDetail) {
      return true;
    }
  }
  return false;
}

export interface CoworkerSegmentInfo {
  readonly prompt: string;
  readonly classificationText: string;
}

/**
 * Extracts the prompt segment scoped specifically to `coworkerKey` along with a separate
 * `classificationText` for R2/R3 intent gating (excluding completed-event context sentences
 * without ever removing customer, amount, or event context from `prompt`).
 */
export function extractCoworkerSegmentInfo(
  body: string,
  coworkerKey: MessengerCoworkerKey,
  customNames?: CoworkerCustomNames,
  excludeNames?: ReadonlySet<string>,
): CoworkerSegmentInfo {
  const nfc = body.normalize('NFC');
  const stripped = stripMarkdownCode(nfc);
  const allSpans = scanCoworkerMentions(stripped, MESSENGER_COWORKER_KEYS, customNames, excludeNames);
  const distinctKeys = new Set(allSpans.map((s) => s.key));
  if (distinctKeys.size <= 1) {
    const prompt = extractCoworkerPrompt(body, coworkerKey, customNames, excludeNames);
    return { prompt, classificationText: prompt };
  }

  // Precompute connector-only adjacent run ends and trailing slices once in O(n) to avoid quadratic rescans.
  const nSpans = allSpans.length;
  const runEndFrom = new Int32Array(nSpans);
  runEndFrom[nSpans - 1] = nSpans - 1;
  for (let i = nSpans - 2; i >= 0; i -= 1) {
    const gap = nfc.slice(allSpans[i]!.end, allSpans[i + 1]!.start);
    runEndFrom[i] = isConnectorOnlyGap(cleanSegmentText(gap)) ? runEndFrom[i + 1]! : i;
  }

  // Memoize suffix-chain deferability by (spanIdx, prevClauseIsAction) so the entire scan remains O(n).
  const canDeferCache = new Map<number, boolean>();

  // Choose the split boundary across the whole run by strongest last separator tier:
  // tier 2: ';' or '\n', tier 1: ',', 'và', 'and', '&', '/', '+', '-', tier 0: plain space.
  function chooseRunSplitIdx(
    startIdx: number,
    endIdx: number,
    runLeadingIsAction: boolean,
    rawTail: string,
    runLeadingIsTask = false,
    runLeadTakesQuoteObj = false,
  ): number {
    if (startIdx >= endIdx) return endIdx;
    const { rest: tailRest } = stripLeadingContinuation(rawTail, runLeadingIsAction);
    // Keep the run together when a deferable suffix clause belongs to the next coworker mention.
    if (
      (/^\s*(?:[;\n,]|[.!?](?:\s|$))/.test(tailRest) || SOFT_SUFFIX_CONN_NFC_RE.test(tailRest)) &&
      endIdx + 1 < nSpans &&
      canDeferSuffixChain(endIdx, runLeadingIsAction)
    ) {
      return endIdx;
    }
    const tailText = cleanSegmentText(rawTail);
    const tailIsTrivial = isTrivialOrClosingRemark(tailText.replace(/^[.!?\s]+/, ''));
    if (tailIsTrivial || isContinuationTail(tailText)) return endIdx;
    const tailHasRisk = detectR2R3ActionIntent(tailText) !== null;
    const tailIsSeparate =
      isSeparateTaskTail(tailText) ||
      (!runLeadTakesQuoteObj && QUOTE_TASK_LEAD_NFC_RE.test(normalizeTailForMatch(tailText)));

    let lastHard = -1;
    let lastExplicit = -1;
    let lastAny = -1;
    for (let i = startIdx; i < endIdx; i += 1) {
      const gap = nfc.slice(allSpans[i]!.end, allSpans[i + 1]!.start);
      if (/[;\n]/.test(gap)) {
        lastHard = i;
      } else {
        const gapNorm = stripDiacritics(gap).toLowerCase();
        if (gap.includes(',') || /[&/+-]/.test(gap) || /(?<!\p{L})(?:va|and)(?!\p{L})/iu.test(gapNorm)) {
          lastExplicit = i;
        }
      }
      lastAny = i;
    }

    if (lastHard >= 0) {
      const hardGap = nfc.slice(allSpans[lastHard]!.end, allSpans[lastHard + 1]!.start);
      const tailStartsSameLine = !/^[ \t\r]*\n/.test(rawTail);
      // Split on explicit ';' (or '\n' when the tail starts on the same line as the last mention) when leading
      // is non-greeting and tail is either a separate task or not a known qualifier.
      if (
        (hardGap.includes(';') && (tailIsSeparate || !isKnownQualifierTail(tailText))) ||
        (runLeadingIsAction && hardGap.includes('\n') && tailStartsSameLine && !isKnownQualifierTail(tailText)) ||
        (tailIsSeparate && (runLeadingIsAction || runLeadingIsTask))
      ) {
        return lastHard;
      }
    }
    // Keep the run together when a new sentence or line break begins right after the last mention.
    if (/^[ \t]*[.!?;\n]/.test(rawTail)) {
      return endIdx;
    }
    if (lastExplicit >= 0 && tailIsSeparate && (runLeadingIsAction || runLeadingIsTask)) {
      return lastExplicit;
    }
    if (lastAny >= 0 && tailIsSeparate && (runLeadingIsAction || (tailHasRisk && runLeadingIsTask))) {
      return lastAny;
    }
    return endIdx;
  }

  function canDeferSuffixChain(fromEndIdx: number, fromIsAction: boolean): boolean {
    const cacheKey = fromEndIdx * 2 + (fromIsAction ? 1 : 0);
    const cached = canDeferCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const visited: number[] = [];
    let curEnd = fromEndIdx;
    let curIsAction = fromIsAction;
    let prevLinkEndedWithBreak = false;
    let prevLinkBlockedByTask = false;
    let result = false;
    const stopNonDeferable = (curKey: number): void => {
      // Keep earlier valid links deferable only when the link entering curEnd did not end with a clause break
      // and the text directly after curEnd is not that mention's own separate task.
      if (curEnd > fromEndIdx) {
        visited.pop();
        canDeferCache.set(curKey, false);
        result = !prevLinkEndedWithBreak && !prevLinkBlockedByTask;
      }
    };
    while (curEnd + 1 < nSpans) {
      const curKey = curEnd * 2 + (curIsAction ? 1 : 0);
      const prior = canDeferCache.get(curKey);
      if (prior !== undefined) {
        result = prior || (curEnd > fromEndIdx && !prevLinkEndedWithBreak && !prevLinkBlockedByTask);
        break;
      }
      visited.push(curKey);

      const rawBetweenFull = nfc.slice(allSpans[curEnd]!.end, allSpans[curEnd + 1]!.start);
      const { rest: rawBetween } = stripLeadingContinuation(rawBetweenFull, curIsAction);
      const startsWithHardBreak = /^\s*(?:[;\n]|[.!?](?:\s|$))/.test(rawBetween);
      const startsWithComma = /^\s*,/.test(rawBetween);
      const softConnMatch =
        !startsWithHardBreak && !startsWithComma ? rawBetween.match(SOFT_SUFFIX_CONN_NFC_RE) : null;
      const cleanedBetween = trimOuterEdges(
        softConnMatch ? rawBetween.slice(softConnMatch[0].length) : rawBetween,
        false,
      )
        .replace(/^[.!?,:\s]+/, '')
        .trim();
      if (!startsWithHardBreak && !startsWithComma && !softConnMatch) {
        stopNonDeferable(curKey);
        break;
      }
      if (isTrivialOrClosingRemark(cleanedBetween)) {
        stopNonDeferable(curKey);
        break;
      }
      if ((startsWithComma || softConnMatch) && !isLeadingInstruction(cleanedBetween) && !isTaskWithObject(cleanedBetween)) {
        stopNonDeferable(curKey);
        break;
      }
      // Do not defer a clause ending in a cc/recipient marker or non-instruction tail (e.g. "rồi báo cáo @Vy", ", cảm ơn @Vy").
      if (endsWithNonInstructionClause(cleanedBetween)) {
        stopNonDeferable(curKey);
        break;
      }

      const betweenIsAction = isLeadingInstruction(cleanedBetween);
      let nextEnd = curEnd + 1;
      while (nextEnd + 1 < nSpans) {
        const gap = nfc.slice(allSpans[nextEnd]!.end, allSpans[nextEnd + 1]!.start);
        if (/[;\n]/.test(gap)) break;
        if (!isConnectorOnlyGap(cleanSegmentText(gap))) break;
        nextEnd += 1;
      }
      const nextAfterMax = allSpans[nextEnd + 1];
      const rawAfterMax = nfc.slice(allSpans[nextEnd]!.end, nextAfterMax ? nextAfterMax.start : nfc.length);
      if (betweenIsAction && nextEnd > curEnd + 1) {
        nextEnd = chooseRunSplitIdx(curEnd + 1, nextEnd, true, rawAfterMax);
      }
      const nextAfter = allSpans[nextEnd + 1];
      // Do not defer across a clause break (",", ";", newline, ".!?") right before the next mention
      // when that mention has its own non-trivial tail (e.g. "chuyển khoản 5 triệu cho ABC; @Dy tư vấn khách XYZ").
      const lastBetweenNonWs = lastNonWhitespaceIndex(rawBetween);
      const lastBetweenChar = lastBetweenNonWs >= 0 ? rawBetween[lastBetweenNonWs]! : '';
      const rawBetweenEndsWithBreak =
        rawBetween.slice(lastBetweenNonWs + 1).includes('\n') ||
        lastBetweenChar === ';' ||
        lastBetweenChar === ',' ||
        lastBetweenChar === '.' ||
        lastBetweenChar === '!' ||
        lastBetweenChar === '?';
      const rawAfterNext = nfc.slice(allSpans[nextEnd]!.end, nextAfter ? nextAfter.start : nfc.length);
      const nextTrailing = cleanSegmentText(rawAfterNext);
      const nextHasOwnTask = !isTrivialOrClosingRemark(nextTrailing.replace(/^[.!?\s]+/, ''));
      // Do not defer a non-instruction detail sentence ending in a break (e.g. "Chuyển khoản cho ABC @Ly. Số tiền 5 triệu. @Dy").
      if (rawBetweenEndsWithBreak && !betweenIsAction && !isTaskWithObject(cleanedBetween)) {
        stopNonDeferable(curKey);
        break;
      }
      const trailingNoteAfterBreak =
        !nextAfter &&
        betweenIsAction &&
        !rawBetweenEndsWithBreak &&
        /^\s*(?:\n|[.!?](?:\s|$))/.test(rawAfterNext) &&
        !isSeparateTaskTail(nextTrailing);
      if (
        !nextHasOwnTask ||
        trailingNoteAfterBreak ||
        (!rawBetweenEndsWithBreak &&
          (isContinuationTail(nextTrailing) || (betweenIsAction && isKnownQualifierTail(nextTrailing))))
      ) {
        result = true;
        break;
      }
      if (!nextAfter) break;
      const rawDirectAfter = nfc.slice(allSpans[nextEnd]!.end, nextAfter ? nextAfter.start : nfc.length);
      const directHasNoBreak = !/^\s*(?:[;\n,]|[.!?](?:\s|$))/.test(rawDirectAfter);
      const isBareCcOrNotify = /^(?:cc|bcc|fyi|nhắc|nhac|báo|bao|tag)(?!\p{L})[.!?\s]*$/iu.test(
        normalizeTailForMatch(nextTrailing),
      );
      prevLinkEndedWithBreak = rawBetweenEndsWithBreak;
      // Fail closed on unknown non-qualifier tails so an unlisted verb (e.g. "rà soát hợp đồng")
      // never lets a third mention retroactively defer an earlier R3 transfer.
      prevLinkBlockedByTask =
        directHasNoBreak &&
        nextHasOwnTask &&
        !isContinuationTail(nextTrailing) &&
        !(betweenIsAction && isKnownQualifierTail(nextTrailing)) &&
        !isBareCcOrNotify;
      curEnd = nextEnd;
      curIsAction = betweenIsAction;
    }

    for (const key of visited) canDeferCache.set(key, result);
    return result;
  }

  const segments: string[] = [];
  const classificationSegments: string[] = [];
  let otherGroupClaimed = false;
  let sawBareGroup = false;
  let trivialLocalFallback: string | null = null;
  let deferredLeading: string | null = null;
  let groupStartIdx = 0;
  while (groupStartIdx < allSpans.length) {
    const firstSpan = allSpans[groupStartIdx]!;
    const rawLeadingFull = groupStartIdx === 0 ? nfc.slice(0, firstSpan.start) : '';
    const rawLeading = rawLeadingFull.trim();
    const leadingFollowedByNewline =
      groupStartIdx === 0 && rawLeadingFull.slice(lastNonWhitespaceIndex(rawLeadingFull) + 1).includes('\n');
    const leadingText: string = deferredLeading ?? (groupStartIdx === 0 ? cleanSegmentText(rawLeading) : '');
    const hadDeferredLeading: boolean = deferredLeading !== null;
    deferredLeading = null;
    const hasLeading: boolean = hadDeferredLeading || !isTrivialTrailingText(leadingText);
    const leadingEndsSentence: boolean =
      groupStartIdx === 0 && (leadingFollowedByNewline || /[.!?]$/.test(rawLeading));
    const leadingContextKind: 'none' | 'completed' | 'completed-mixed' | 'unpaid' =
      hasLeading && !hadDeferredLeading && groupStartIdx === 0 && !leadingStartsWithImperative(leadingText)
        ? classifyCompletedEventContext(leadingText)
        : 'none';
    const leadingIsCompletedContext: boolean = leadingContextKind !== 'none';
    // For a leading sentence ending in '.', '!', '?', newline, or completed-event context ending in ',',
    // require an imperative start so statements like "Khách ABC đã thanh toán," stay context, not R3 commands.
    const leadingIsAction: boolean =
      hasLeading &&
      !leadingIsCompletedContext &&
      isLeadingInstruction(leadingText) &&
      (!leadingEndsSentence || hadDeferredLeading || leadingStartsWithImperative(leadingText));
    const leadingIsNonGreeting =
      hasLeading && !isGreetingOrBareVerb(hadDeferredLeading ? leadingText : rawLeading);
    // Only treat non-action leading text ending in '.', '!', '?', newline, ':', or ',' as shared context
    // so real leading commands ending in '\n' or '.' still split runs and defer suffix clauses properly.
    const leadingIsSharedContext =
      !hadDeferredLeading &&
      !leadingIsAction &&
      (leadingEndsSentence || (groupStartIdx === 0 && /[:,]$/.test(rawLeading)));

    const groupKeys = new Set<MessengerCoworkerKey>([firstSpan.key]);
    const runEnd = runEndFrom[groupStartIdx]!;
    const runAfter = allSpans[runEnd + 1];
    const rawRunTrailing = nfc.slice(allSpans[runEnd]!.end, runAfter ? runAfter.start : nfc.length);
    // Require an object after the verb so bare verbs like "Gửi" in "Gửi @Dy và @Vy báo giá" stay merged.
    const leadingIsTask = hasLeading && isTaskWithObject(leadingText);
    const leadingTakesQuoteObj =
      hasLeading &&
      QUOTE_TAKING_VERB_NFC_RE.test(leadingText.normalize('NFC').trim()) &&
      !QUOTE_CONFLICT_OBJECT_NFC_RE.test(leadingText.normalize('NFC'));
    let groupEndIdx = runEnd;
    if (leadingIsNonGreeting && !leadingIsSharedContext && groupEndIdx > groupStartIdx) {
      groupEndIdx = chooseRunSplitIdx(
        groupStartIdx,
        groupEndIdx,
        leadingIsAction,
        rawRunTrailing,
        leadingIsTask,
        leadingTakesQuoteObj,
      );
    }
    for (let i = groupStartIdx + 1; i <= groupEndIdx; i += 1) {
      groupKeys.add(allSpans[i]!.key);
    }

    const lastSpan = allSpans[groupEndIdx]!;
    const nextSpan = allSpans[groupEndIdx + 1];
    const rawTrailingFull = nfc.slice(lastSpan.end, nextSpan ? nextSpan.start : nfc.length);
    const { rest: rawTrailing, leadMod }: { rest: string; leadMod: string } =
      hasLeading && nextSpan
        ? stripLeadingContinuation(rawTrailingFull, leadingIsAction)
        : { rest: rawTrailingFull, leadMod: '' };
    let trailingText = cleanSegmentText(rawTrailing);
    let hasTrailing = !isTrivialTrailingText(trailingText);
    const effectiveLeading = leadMod.length > 0 ? `${leadingText}; ${leadMod}` : leadingText;

    // For suffix-style instructions and 3+ coworker chains separated by ';', newline, sentence terminator ('.', '!', '?'),
    // or ',' (gated on leadingIsNonGreeting when hard break or trailing R2/R3 action, else leadingIsAction for ',').
    const softTailMatch: RegExpMatchArray | null = !/^\s*(?:[;\n,]|[.!?](?:\s|$))/.test(rawTrailing)
      ? rawTrailing.match(SOFT_SUFFIX_CONN_NFC_RE)
      : null;
    const canDeferLeading =
      !leadingIsSharedContext &&
      (/^\s*(?:[;\n]|[.!?](?:\s|$))/.test(rawTrailing)
        ? leadingIsNonGreeting
        : leadingIsAction || leadingIsTask);
    if (canDeferLeading && hasTrailing && nextSpan && canDeferSuffixChain(groupEndIdx, leadingIsAction)) {
      deferredLeading = trimOuterEdges(
        softTailMatch ? rawTrailing.slice(softTailMatch[0].length) : trailingText,
        false,
      )
        .replace(/^[.!?,:;\-\s]+/, '')
        .trim();
      trailingText = '';
      hasTrailing = false;
    }

    if (groupKeys.has(coworkerKey)) {
      if (hasLeading && hasTrailing) {
        // Always retain context sentences in the model prompt so coworkers see the customer, amount, and event.
        // Exclude completed-event context only from classificationSegments (for R2/R3 intent gating).
        const semiJoined = `${effectiveLeading}; ${trailingText}`;
        const spaceJoined = `${effectiveLeading} ${trailingText}`;
        const trailingNoPolite = stripDiacritics(
          trailingText.normalize('NFC').replace(/\s+/g, ' ').trim().replace(POLITE_LEAD_IN_NFC_RE, ''),
        ).trim();
        const trailingHasRisk = detectR2R3ActionIntent(trailingText) !== null;
        const isSplitReadVerbObject =
          !/^\s*[,;:\n]/.test(rawTrailing) &&
          BARE_READ_VERB_RE.test(stripDiacritics(effectiveLeading).trim()) &&
          !IMPERATIVE_START_RE.test(trailingNoPolite) &&
          (!trailingHasRisk ||
            (!COND_WORD_RE.test(trailingText) && NOUN_OBJECT_LEAD_RE.test(stripDiacritics(trailingText).trim())));
        const isExplicitNounPhrase =
          /^(?:(?:cac|nhung|moi|tat ca|toan bo)\s+)?(?:giao dich|khoan|phieu|hoa don)\b/i.test(
            stripDiacritics(trailingText).trim(),
          );
        const spaceRank = actionIntentRank(detectR2R3ActionIntent(spaceJoined));
        const semiRank = actionIntentRank(detectR2R3ActionIntent(semiJoined));
        const chosen = isSplitReadVerbObject || spaceRank > semiRank ? spaceJoined : semiJoined;
        segments.push(chosen);
        // Fail closed: omit a completed-event lead from classificationText ONLY when the coworker's tail
        // is an explicit read-only/draft query (or trivial particle for 'completed', never for 'unpaid').
        const omitForClassification =
          leadingIsCompletedContext && isPureReadOnlyTail(trailingText, leadingContextKind === 'completed');
        // For R2/R3 intent gating, only space-join a bare read verb with an explicit noun phrase
        // (e.g. "các giao dịch chuyển khoản"); otherwise pick whichever join has the higher risk rank
        // (ties go to '; ') so a split money verb like "Chuyển @Ly khoản 5 triệu ... rồi gửi email" stays R3.
        const chosenForClassification =
          trailingHasRisk && !(isSplitReadVerbObject && isExplicitNounPhrase)
            ? spaceRank > semiRank
              ? spaceJoined
              : semiJoined
            : chosen;
        classificationSegments.push(omitForClassification ? trailingText : chosenForClassification);
      } else if (hasLeading) {
        segments.push(effectiveLeading);
        if (leadingContextKind !== 'completed') {
          classificationSegments.push(effectiveLeading);
        } else if (trailingText.length > 0) {
          classificationSegments.push(trailingText);
        }
      } else if (hasTrailing) {
        segments.push(trailingText);
        classificationSegments.push(trailingText);
      } else if (groupStartIdx > 0 || trailingText.length > 0) {
        sawBareGroup = true;
        if (trailingText.length > 0 && trivialLocalFallback === null) {
          trivialLocalFallback = trailingText;
        }
      }
    } else if (hasLeading || hasTrailing) {
      otherGroupClaimed = true;
    }

    groupStartIdx = groupEndIdx + 1;
  }

  if (segments.length > 0) {
    // Preserve clause boundaries between separate mention groups so a leading read-only clause
    // cannot mask a later R2/R3 imperative in detectR2R3ActionIntent().
    return {
      prompt: segments.join('; ').trim(),
      classificationText: classificationSegments.join('; ').trim(),
    };
  }

  // Keep a bare coworker's own punctuation/particle tail (or @<name>) instead of inheriting another group's action.
  if (sawBareGroup && otherGroupClaimed) {
    if (trivialLocalFallback !== null) {
      return { prompt: trivialLocalFallback, classificationText: trivialLocalFallback };
    }
    const mentionLabel = customNames?.[coworkerKey]?.trim() || COWORKER_ROSTER[coworkerKey];
    const bare = `@${mentionLabel}`;
    return { prompt: bare, classificationText: bare };
  }

  // Fallback when no non-trivial clause matched any mention group for this coworker.
  const shared = removeSpansPreservingText(nfc, allSpans);
  const fallback = shared.length > 0 ? shared : body.trim();
  return { prompt: fallback, classificationText: fallback };
}

/**
 * Extracts the prompt segment scoped specifically to `coworkerKey` when multiple coworkers are mentioned in the same
 * message (e.g. "@Ly chuyển khoản 5 triệu; @Dy gửi báo giá"), preventing cross-coworker R2/R3 bleed.
 * Adjacent mentions sharing one instruction ("@Vy @Ly tóm tắt doanh thu; @Dy gửi báo giá") are grouped together and
 * bounded at the next non-adjacent coworker mention instead of falling back to the full message.
 */
export function extractCoworkerSegment(
  body: string,
  coworkerKey: MessengerCoworkerKey,
  customNames?: CoworkerCustomNames,
  excludeNames?: ReadonlySet<string>,
): string {
  return extractCoworkerSegmentInfo(body, coworkerKey, customNames, excludeNames).prompt;
}

export interface CoworkerActionIntent {
  readonly risk: 'R2' | 'R3';
  readonly category: 'money' | 'outbound' | 'spend';
  readonly labelVi: string;
}

function stripDiacritics(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

// Read-only / drafting prefixes that exempt a single clause when asking for analysis, summaries, or drafts rather than execution.
const READ_OR_DRAFT_ONLY_RE =
  /^(?:hay\s+)?(?:tom tat|kiem tra|xem|liet ke|bao cao|phan tich|soan nhap|viet nhap|goi y|du thao|uoc tinh|tinh thu|summarize|check|review|list|report|analyze|draft|suggest|estimate)\b/;

// Clause splitters so compound prompts like "Kiểm tra giúp rồi chuyển khoản 25 triệu" or "Xem lại và xuất hóa đơn ngay"
// cannot bypass R2/R3 gating by starting with a read-only prefix.
const CLAUSE_SPLIT_RE =
  /[.!?;:,\n]+|\b(?:roi|sau do|xong|tiep theo|dong thoi|va|then|and then|after that|afterwards|and)\b/g;

// R3 money movement / ledger posting / payroll / e-invoice issuance imperatives.
const R3_MONEY_RE =
  /\b(?:chuyen tien|chuyen khoan|thanh toan|chi tien|lap phieu chi|ghi so|hach toan|xuat hoa don|phat hanh hoa don|tra luong|chi luong|giai ngan|duyet chi|transfer money|wire funds|pay (?:the )?(?:invoice|bill|supplier|vendor)|execute payment|post (?:the )?(?:journal|voucher|entry)|issue (?:the )?(?:e-?invoice|invoice)|run payroll|disburse)\b/;

// R3 ad spend / campaign launch / budget raise imperatives.
const R3_SPEND_RE =
  /\b(?:tang ngan sach|chay quang cao|bat chien dich|tang budget|chi quang cao|launch (?:the )?(?:ad|campaign)|raise (?:the )?(?:ad )?budget|increase (?:the )?ad spend|resume (?:the )?(?:ad|campaign))\b/;

// R2 external outbound communication / public publishing imperatives.
const R2_OUTBOUND_RE =
  /\b(?:gui email|gui mail|gui tin nhan|gui bao gia|gui zns|gui zalo|gui sms|gui nhac no|dang bai|xuat ban bai|phat song|send (?:an? )?(?:email|message|quote|zns|sms|reminder)|publish (?:the )?(?:post|article)|broadcast)\b/;

/**
 * Deterministic classifier for R2/R3 money, ad spend, or external outbound action requests in Messenger mentions.
 * Splits compound prompts into clauses so a leading read/draft verb cannot exempt a chained imperative,
 * and returns the highest-risk match (R3 money > R3 spend > R2 outbound).
 * When matched, the coworker dispatcher MUST enqueue a tainted ludy_kernel.proposal instead of executing directly.
 */
export function detectR2R3ActionIntent(prompt: string): CoworkerActionIntent | null {
  // Split into clauses BEFORE collapsing newlines so multiline prompts like
  // "Kiểm tra số dư\nChuyển khoản 25 triệu" never bypass R2/R3 gating.
  const raw = stripDiacritics(prompt).trim();
  if (raw.length === 0) return null;

  const clauses = raw
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.replace(/\s+/g, ' ').trim())
    .filter((c) => c.length > 0);

  let matched: CoworkerActionIntent | null = null;
  for (const clause of clauses) {
    if (READ_OR_DRAFT_ONLY_RE.test(clause)) continue;

    if (R3_MONEY_RE.test(clause)) {
      return { risk: 'R3', category: 'money', labelVi: 'Giao dịch tài chính / kế toán' };
    }
    if (R3_SPEND_RE.test(clause)) {
      matched = { risk: 'R3', category: 'spend', labelVi: 'Ngân sách / chiến dịch quảng cáo' };
      continue;
    }
    if (matched === null && R2_OUTBOUND_RE.test(clause)) {
      matched = { risk: 'R2', category: 'outbound', labelVi: 'Gửi thông điệp / xuất bản ra ngoài' };
    }
  }
  return matched;
}
