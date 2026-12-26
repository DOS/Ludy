// SPDX-License-Identifier: AGPL-3.0-only
// Pure Hermes-safe domain model for Mobile Meetings Initiative 4L-3 (issue #13009):
// 1. 8 Vietnam SME quick templates mapped to BuiltInSummaryTemplate + deterministic smart recommender
//    and non-destructive structured note scaffold builder (honoring NOTES_BODY_MAX).
// 2. Linear-time Hermes-safe PII / UUID / token scrubber for executive & coaching share text.
// 3. 60-second SME Owner Weekly Executive Summary calculator from already-loaded DigestFacts.
// 4. Deterministic 0-100 Sales/CS Call Quality Scorecard rubric with [mm:ss] citations,
//    manual overrides, and scrubbed coaching share summary.
// Zero ES2018 Unicode property escapes, zero regex lookbehinds, zero em dashes, zero LLM calls,
// zero contract-package imports.

import type { QueryClient } from '@tanstack/react-query';
import type { Locale } from '../approvals/format.ts';
import {
  isCombiningMarkCodePoint,
  isUnicodeControlOrFormat,
  sanitizeHermesDisplayLine,
} from './hermes-unicode.ts';
import {
  digestItemDueDate,
  formatTranscriptClock,
  type DigestFacts,
  type MeetingActionItem,
  type MeetingResults,
  type MeetingTranscriptSegment,
} from './model.ts';
import {
  NOTES_BODY_MAX,
  type BuiltInSummaryTemplate,
} from './recording-model.ts';

// ---------------------------------------------------------------------------
// Shared Hermes-safe Unicode & Text Helpers
// ---------------------------------------------------------------------------

const VIETNAM_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const ISO_YMD_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const EMAIL_RE =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:(?::\d+)?(?:[/#?][^\s<>]*)?)?/g;
const SCHEME_URL_RE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]+/gi;
const API_PATH_RE = /\/api\/[^\s<>]*/gi;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SECRET_TOKEN_RE =
  /\b(?:Bearer[ \t]+[A-Za-z0-9._~+/-]{12,}|(?:sk|pk|rk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|ludy)_[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,})\b/gi;
const VN_84_PHONE_RE =
  /(?:\(\+?84\)|\+84|\b0084|\b84)(?:[ \t.-]?\(0\))?(?:[ \t.-]?[35789](?:[ \t.-]?\d){8}|[ \t.-]?2(?:[ \t.-]?\d){8,9})\b/g;
const INTL_PHONE_RE =
  /(?:\(\+\d{1,3}\)|\+\d{1,3})(?:[ \t.-]?\(0?\d{0,3}\))?(?:[ \t.-]?\d{1,4}(?:[ \t.-]\d{1,4}){1,4}|[ \t.-]?\d{6,12})\b/g;
const LOCAL_PHONE_RE =
  /(?:\(0\d{1,3}\)[ \t.-]?\d(?:[ \t.-]?\d){6,8}\b|\b0(?:[ \t.-]?[35789](?:[ \t.-]?\d){8}|[ \t.-]?2(?:[ \t.-]?\d){8,9}|[ \t.-]?1(?:[ \t.-]?\d){9})\b)/g;
const UNSIGNED_THOUSANDS_RE = /^\d{1,3}(?:\.\d{3}){2,}$/;
const SIGNED_THOUSANDS_RE = /^\+\d{1,3}(?:\.\d{3}){2,}$/;
const CURRENCY_AFTER_RE =
  /^[ \t]*(?:(?:đ|đồng|triệu|tỷ|vnđ)(?![a-z0-9\u00c0-\u024f\u1e00-\u1eff])|₫|vnd\b|usd\b|eur\b|%)/i;
const NON_CURRENCY_DONG_RE =
  /^[ \t]*đồng[ \t]+(?:ý|thời|nghiệp|hành|bộ|tình|thuận|loạt|hương|đội|môn|nhất|đều|cấp|quyền|chủ|sáng|phục|hồ|hóa|hội|minh|tâm|bào|cảm|dạng|giá|dư|bằng|tính|âm|nghĩa|vị)(?![a-z0-9\u00c0-\u024f\u1e00-\u1eff])/i;
const DATE_PREFIX_RE = /^(?:0[1-9]|[12]\d|3[01])([./-])(?:0[1-9]|1[0-2])\1(?:19|20)\d{2}(?:$|[\s.-])/;
const ISO_DATE_PREFIX_RE =
  /^(?:19|20)\d{2}([./-])(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?:$|[\s.-])/;
const LABELED_ID_RE =
  /\b(?:CCCD|CMND|MST|STK|TK|IBAN)(?:[ \t]*\([^()\d\r\n]{0,30}\))?[^\d\r\n.;!?()[\]|]{0,30}(\d[\d \t.-]{6,18}\d)\b/gi;
const SPELLED_LABELED_ID_RE =
  /(^|[\s(,;:])(?:số[ \t]+tài[ \t]+khoản|mã[ \t]+số[ \t]+thuế|căn[ \t]+cước[ \t]+công[ \t]+dân)(?:[ \t]*\([^()\d\r\n]{0,30}\))?[^\d\r\n.;!?()[\]|]{0,30}(\d[\d \t.-]{6,18}\d)\b/gi;
const TWELVE_DIGIT_ID_RE = /\b\d{12}\b/g;
const CARD_DIGITS_RE = /\b(?:\d{4}[ \t-]?){3}\d{4}\b/g;

function foldUnicodeDashes(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if ((code >= 0x2010 && code <= 0x2015) || code === 0x2212) {
      out += '-';
    } else {
      out += raw[i]!;
    }
  }
  return out;
}

export function sanitizeMultilineHermesText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (!isUnicodeControlOrFormat(cp)) {
            out += raw.slice(i, i + 2);
          }
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (code === 0x0a) {
      out += '\n';
      continue;
    }
    if (code === 0x0d) {
      if (i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x0a) i += 1;
      out += '\n';
      continue;
    }
    if (code === 0x2028 || code === 0x2029) {
      out += '\n';
      continue;
    }
    if (
      code === 0x09 ||
      code === 0x00a0 ||
      (code >= 0x2000 && code <= 0x200a) ||
      code === 0x202f ||
      code === 0x205f ||
      code === 0x3000
    ) {
      out += ' ';
      continue;
    }
    if (isUnicodeControlOrFormat(code)) {
      continue;
    }
    if ((code >= 0x2010 && code <= 0x2015) || code === 0x2212) {
      out += '-';
      continue;
    }
    out += raw[i]!;
  }
  return out.normalize('NFC');
}

export function truncateCodePointsSafe(raw: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0 || raw.length === 0) return '';
  if (raw.length <= maxCodePoints) return raw;
  let count = 0;
  let i = 0;
  while (i < raw.length && count < maxCodePoints) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < raw.length) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 2;
        count += 1;
        continue;
      }
    }
    i += 1;
    count += 1;
  }
  return raw.slice(0, i);
}

export function countCodePoints(raw: string): number {
  let count = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < raw.length) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}

/**
 * Hermes-safe Vietnamese accent folding: NFD decomposes diacritics, strips combining marks
 * via binary-searched BMP/astral ranges (zero Unicode property escapes), maps `đ`/`Đ` to `d`, and lowercases.
 */
export function foldVietnameseAscii(raw: unknown): string {
  const clean = sanitizeHermesDisplayLine(raw);
  if (clean.length === 0) return '';
  const nfd = clean.normalize('NFD');
  let out = '';
  for (let i = 0; i < nfd.length; i += 1) {
    const code = nfd.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < nfd.length) {
      const next = nfd.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        if (!isCombiningMarkCodePoint(cp)) {
          out += nfd.slice(i, i + 2);
        }
        i += 1;
        continue;
      }
    }
    if (isCombiningMarkCodePoint(code)) continue;
    if (code === 0x0111 || code === 0x0110) {
      out += 'd';
      continue;
    }
    out += nfd[i]!;
  }
  return out.toLowerCase().replace(/\s+/g, ' ').trim();
}

function isCurrencyAfter(after: string): boolean {
  if (!CURRENCY_AFTER_RE.test(after)) return false;
  if (NON_CURRENCY_DONG_RE.test(after)) return false;
  return true;
}

function isSignedGroupedAmount(match: string, after: string): boolean {
  if (!SIGNED_THOUSANDS_RE.test(match)) return false;
  if (isCurrencyAfter(after)) return true;
  if (match.startsWith('+84.')) return false;
  return match.endsWith('.000');
}

function isUnsignedGroupedAmount(match: string, after: string): boolean {
  if (!UNSIGNED_THOUSANDS_RE.test(match)) return false;
  return isCurrencyAfter(after) || match.endsWith('.000');
}

function scrubLabeledIdsHermes(text: string): string {
  const isSensitiveNumber = (num: string, after: string): boolean => {
    if (DATE_PREFIX_RE.test(num) || ISO_DATE_PREFIX_RE.test(num)) {
      return false;
    }
    if (UNSIGNED_THOUSANDS_RE.test(num) && isCurrencyAfter(after)) {
      return false;
    }
    const digits = num.replace(/\D/g, '');
    return digits.length >= 8 && digits.length <= 18;
  };
  return text
    .replace(LABELED_ID_RE, (match, num: string, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      return isSensitiveNumber(num, after) ? '' : match;
    })
    .replace(
      SPELLED_LABELED_ID_RE,
      (match, prefix: string, num: string, offset: number, full: string) => {
        const after = full.slice(offset + match.length);
        return isSensitiveNumber(num, after) ? prefix : match;
      },
    )
    .replace(CARD_DIGITS_RE, (match, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      return isCurrencyAfter(after) ? match : '';
    })
    .replace(TWELVE_DIGIT_ID_RE, (match, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      return isCurrencyAfter(after) ? match : '';
    });
}

function scrubPhonesHermes(text: string): string {
  return text
    .replace(VN_84_PHONE_RE, (match, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      if (
        isCurrencyAfter(after) ||
        isSignedGroupedAmount(match, after) ||
        isUnsignedGroupedAmount(match, after) ||
        DATE_PREFIX_RE.test(match) ||
        ISO_DATE_PREFIX_RE.test(match)
      ) {
        return match;
      }
      return '';
    })
    .replace(INTL_PHONE_RE, (match, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      if (
        isCurrencyAfter(after) ||
        isSignedGroupedAmount(match, after) ||
        DATE_PREFIX_RE.test(match) ||
        ISO_DATE_PREFIX_RE.test(match)
      ) {
        return match;
      }
      const digits = match.replace(/\D/g, '');
      if (digits.length < 8 || digits.length > 15) return match;
      return '';
    })
    .replace(LOCAL_PHONE_RE, (match) => {
      if (DATE_PREFIX_RE.test(match) || ISO_DATE_PREFIX_RE.test(match)) {
        return match;
      }
      const digits = match.replace(/\D/g, '');
      if (digits.length < 9 || digits.length > 12) return match;
      return '';
    });
}

/**
 * Linear-time Hermes-safe PII / UUID / secret-token scrubber for Zalo/Email executive
 * and coaching share text. Preserves VND monetary amounts and dates.
 */
export function scrubExecutiveShareText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const normalized = sanitizeMultilineHermesText(raw)
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' '))
    .join('\n');
  const stripped = normalized
    .replace(JWT_TOKEN_RE, '')
    .replace(SECRET_TOKEN_RE, '')
    .replace(SCHEME_URL_RE, '')
    .replace(EMAIL_RE, '')
    .replace(API_PATH_RE, '')
    .replace(UUID_RE, '');
  const scrubbed = scrubPhonesHermes(scrubLabeledIdsHermes(stripped));
  return scrubbed
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function scrubExecutiveShareLine(raw: unknown, maxLen = 200): string {
  const single = foldUnicodeDashes(sanitizeHermesDisplayLine(raw))
    .replace(/[ \t]{2,}/g, ' ')
    .replace(JWT_TOKEN_RE, '')
    .replace(SECRET_TOKEN_RE, '')
    .replace(SCHEME_URL_RE, '')
    .replace(EMAIL_RE, '')
    .replace(API_PATH_RE, '')
    .replace(UUID_RE, '');
  const scrubbed = scrubPhonesHermes(scrubLabeledIdsHermes(single))
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  if (scrubbed.length <= maxLen) return scrubbed;
  const cut = truncateCodePointsSafe(scrubbed, maxLen <= 3 ? maxLen : maxLen - 3);
  return maxLen <= 3 ? cut : `${cut}...`;
}

// ---------------------------------------------------------------------------
// 1. Vietnam SME Quick Templates & Deterministic Smart Recommender
// ---------------------------------------------------------------------------

export const SME_QUICK_TEMPLATE_IDS = [
  'sales_b2b_discovery',
  'quote_contract_close',
  'product_demo',
  'project_progress',
  'hiring_interview',
  'cs_renewal',
  'weekly_standup',
  'supplier_negotiation',
] as const;

export type SmeQuickTemplateId = (typeof SME_QUICK_TEMPLATE_IDS)[number];

export interface SmeQuickTemplate {
  readonly id: SmeQuickTemplateId;
  readonly builtInTemplate: BuiltInSummaryTemplate;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly descriptionVi: string;
  readonly descriptionEn: string;
  readonly sectionCuesVi: readonly string[];
  readonly sectionCuesEn: readonly string[];
  readonly recommendKeywords: readonly string[];
}

export const SME_QUICK_TEMPLATES: readonly SmeQuickTemplate[] = [
  {
    id: 'sales_b2b_discovery',
    builtInTemplate: 'customer',
    labelVi: 'Khảo sát B2B',
    labelEn: 'B2B Discovery',
    descriptionVi: 'Tìm hiểu nhu cầu, ngân sách, người quyết định và mốc triển khai của khách hàng.',
    descriptionEn: 'Capture customer pain points, budget, decision maker, and rollout timeline.',
    sectionCuesVi: [
      '- Nhu cầu & nỗi đau hiện tại:',
      '- Ngân sách & quy mô dự kiến:',
      '- Người quyết định & quy trình duyệt:',
      '- Mốc triển khai & bước tiếp theo:',
    ],
    sectionCuesEn: [
      '- Current needs & pain points:',
      '- Expected budget & scope:',
      '- Decision maker & approval flow:',
      '- Target timeline & next step:',
    ],
    recommendKeywords: [
      'khao sat',
      'discovery',
      'ban hang',
      'sales',
      'tu van',
      'khach hang moi',
      'tim hieu nhu cau',
      'lead',
      'co hoi',
    ],
  },
  {
    id: 'quote_contract_close',
    builtInTemplate: 'customer',
    labelVi: 'Báo giá & Chốt HĐ',
    labelEn: 'Quote & Close',
    descriptionVi: 'Thống nhất phạm vi, đơn giá, chiết khấu, điều khoản thanh toán và ngày ký.',
    descriptionEn: 'Align scope, pricing, discounts, payment terms, and signature date.',
    sectionCuesVi: [
      '- Gói dịch vụ / phạm vi chốt:',
      '- Đơn giá, chiết khấu & điều khoản thanh toán:',
      '- Điểm khách hàng còn băn khoăn:',
      '- Đầu mối ký hợp đồng & hạn gửi bản cuối:',
    ],
    sectionCuesEn: [
      '- Agreed scope / package:',
      '- Pricing, discount & payment terms:',
      '- Remaining objections:',
      '- Signatory & final contract due date:',
    ],
    recommendKeywords: [
      'bao gia',
      'hop dong',
      'chot deal',
      'chot don',
      'ky ket',
      'thuong thao',
      'quote',
      'contract',
      'closing',
      'proposal',
    ],
  },
  {
    id: 'product_demo',
    builtInTemplate: 'customer',
    labelVi: 'Demo sản phẩm',
    labelEn: 'Product Demo',
    descriptionVi: 'Ghi nhận luồng tính năng đã trình diễn, câu hỏi kỹ thuật và yêu cầu dùng thử.',
    descriptionEn: 'Log demonstrated flows, technical questions, and trial setup steps.',
    sectionCuesVi: [
      '- Tính năng khách quan tâm nhất:',
      '- Câu hỏi kỹ thuật / yêu cầu tích hợp:',
      '- Phản hồi sau phần demo:',
      '- Kế hoạch dùng thử (pilot) & ngày đánh giá:',
    ],
    sectionCuesEn: [
      '- Features of highest interest:',
      '- Technical / integration questions:',
      '- Post-demo feedback:',
      '- Trial (pilot) plan & review date:',
    ],
    recommendKeywords: [
      'demo',
      'gioi thieu san pham',
      'trinh dien',
      'walkthrough',
      'dung thu',
      'pilot',
      'poc',
    ],
  },
  {
    id: 'project_progress',
    builtInTemplate: 'briefing',
    labelVi: 'Tiến độ dự án',
    labelEn: 'Project Progress',
    descriptionVi: 'Theo dõi hạng mục hoàn thành, điểm nghẽn, phát sinh và mốc nghiệm thu.',
    descriptionEn: 'Track completed milestones, blockers, scope changes, and acceptance dates.',
    sectionCuesVi: [
      '- Hạng mục đã xong kỳ này:',
      '- Điểm nghẽn / vướng mắc cần tháo gỡ:',
      '- Phát sinh phạm vi / chi phí:',
      '- Đầu việc tuần tới & mốc nghiệm thu:',
    ],
    sectionCuesEn: [
      '- Completed deliverables:',
      '- Active blockers & risks:',
      '- Scope or cost changes:',
      '- Next milestones & acceptance dates:',
    ],
    recommendKeywords: [
      'tien do',
      'du an',
      'nghiem thu',
      'ban giao',
      'trien khai',
      'kickoff',
      'sprint',
      'project',
      'milestone',
      'cong trinh',
    ],
  },
  {
    id: 'hiring_interview',
    builtInTemplate: 'one_on_one',
    labelVi: 'Phỏng vấn tuyển dụng',
    labelEn: 'Hiring Interview',
    descriptionVi: 'Đánh giá kinh nghiệm thực chiến, mức độ phù hợp văn hóa, mức lương kỳ vọng.',
    descriptionEn: 'Capture hands-on experience, team fit, salary expectations, and hiring next steps.',
    sectionCuesVi: [
      '- Kinh nghiệm nổi bật & kết quả thực tế:',
      '- Điểm mạnh / điểm cần lưu ý:',
      '- Mức lương kỳ vọng & ngày có thể nhận việc:',
      '- Đề xuất kết quả (đạt / vòng tiếp / cân nhắc):',
    ],
    sectionCuesEn: [
      '- Relevant experience & outcomes:',
      '- Strengths & watch-outs:',
      '- Compensation & start availability:',
      '- Recommendation (pass / next round / hold):',
    ],
    recommendKeywords: [
      'phong van',
      'tuyen dung',
      'ung vien',
      'interview',
      'hiring',
      'candidate',
      'nhan su',
      'offer',
    ],
  },
  {
    id: 'cs_renewal',
    builtInTemplate: 'customer',
    labelVi: 'CSKH & Gia hạn',
    labelEn: 'CS & Renewal',
    descriptionVi: 'Kiểm tra tình hình sử dụng, xử lý vướng mắc và chốt kế hoạch gia hạn / mở rộng.',
    descriptionEn: 'Review product adoption, resolve issues, and align renewal or expansion plans.',
    sectionCuesVi: [
      '- Tình hình sử dụng & mức độ hài lòng:',
      '- Vướng mắc / yêu cầu hỗ trợ cần xử lý:',
      '- Kết quả đạt được của khách hàng:',
      '- Kế hoạch gia hạn / nâng cấp gói:',
    ],
    sectionCuesEn: [
      '- Usage health & satisfaction:',
      '- Open issues / support requests:',
      '- Value & outcomes achieved:',
      '- Renewal / expansion plan:',
    ],
    recommendKeywords: [
      'cskh',
      'cham soc',
      'gia han',
      'khieu nai',
      'bao hanh',
      'ho tro',
      'renewal',
      'onboarding',
      'support',
      'qbr',
      'customer success',
    ],
  },
  {
    id: 'weekly_standup',
    builtInTemplate: 'briefing',
    labelVi: 'Giao ban tuần',
    labelEn: 'Weekly Standup',
    descriptionVi: 'Điểm nhanh kết quả tuần qua, chỉ số chính, ưu tiên tuần mới và đầu mối xử lý.',
    descriptionEn: 'Review last week outcomes, key numbers, top priorities, and owners.',
    sectionCuesVi: [
      '- Kết quả nổi bật & chỉ số tuần qua:',
      '- Vấn đề tồn đọng cần hỗ trợ chéo:',
      '- 3 ưu tiên trọng tâm tuần tới:',
      '- Quyết định chốt & người chịu trách nhiệm:',
    ],
    sectionCuesEn: [
      '- Key wins & metrics last week:',
      '- Blockers needing cross-team help:',
      '- Top 3 priorities next week:',
      '- Decisions & owners:',
    ],
    recommendKeywords: [
      'giao ban',
      'hop tuan',
      'standup',
      'weekly',
      'tong ket tuan',
      'dinh ky',
      'noi bo',
      'all hands',
    ],
  },
  {
    id: 'supplier_negotiation',
    builtInTemplate: 'supplier',
    labelVi: 'Đàm phán NCC',
    labelEn: 'Supplier Deal',
    descriptionVi: 'Chốt đơn giá nhập, MOQ, chiết khấu sản lượng, công nợ và cam kết giao hàng.',
    descriptionEn: 'Negotiate unit cost, MOQ, volume rebate, payment terms, and delivery SLA.',
    sectionCuesVi: [
      '- Mặt hàng, quy cách & sản lượng (MOQ):',
      '- Đơn giá, chiết khấu & công nợ thanh toán:',
      '- Lịch giao hàng & điều khoản đổi trả/bảo hành:',
      '- Điểm cần xác nhận lại trước khi đặt PO:',
    ],
    sectionCuesEn: [
      '- SKUs, specs & volume (MOQ):',
      '- Unit price, discount & credit terms:',
      '- Delivery schedule & warranty/return SLA:',
      '- Open confirmations before PO:',
    ],
    recommendKeywords: [
      'nha cung cap',
      'ncc',
      'nhap hang',
      'thu mua',
      'don hang mua',
      'supplier',
      'vendor',
      'procurement',
      'moq',
      'cong no',
    ],
  },
] as const;

const SME_TEMPLATE_MAP: ReadonlyMap<SmeQuickTemplateId, SmeQuickTemplate> = new Map(
  SME_QUICK_TEMPLATES.map((tpl) => [tpl.id, tpl]),
);

export function isSmeQuickTemplateId(raw: unknown): raw is SmeQuickTemplateId {
  return typeof raw === 'string' && SME_TEMPLATE_MAP.has(raw as SmeQuickTemplateId);
}

export function getSmeQuickTemplate(id: SmeQuickTemplateId): SmeQuickTemplate {
  return SME_TEMPLATE_MAP.get(id) ?? SME_QUICK_TEMPLATES[0]!;
}

export function smeQuickTemplateLabel(template: SmeQuickTemplate, locale: Locale): string {
  return locale === 'en' ? template.labelEn : template.labelVi;
}

export function smeQuickTemplateDescription(template: SmeQuickTemplate, locale: Locale): string {
  return locale === 'en' ? template.descriptionEn : template.descriptionVi;
}

export function smeQuickTemplateCues(template: SmeQuickTemplate, locale: Locale): readonly string[] {
  return locale === 'en' ? template.sectionCuesEn : template.sectionCuesVi;
}

export interface SmeTemplateRecommendation {
  readonly templateId: SmeQuickTemplateId;
  readonly builtInTemplate: BuiltInSummaryTemplate;
  readonly reason: 'title_keyword' | 'customer_context' | 'project_context' | 'default';
  readonly matchedKeyword: string | null;
}

export function recommendSmeQuickTemplate(input: {
  title?: string | null;
  projectName?: string | null;
  customerName?: string | null;
  hasProject?: boolean;
  hasCustomer?: boolean;
}): SmeTemplateRecommendation {
  const foldedTitle = foldVietnameseAscii(input.title ?? '');
  const foldedProject = foldVietnameseAscii(input.projectName ?? '');
  const foldedCustomer = foldVietnameseAscii(input.customerName ?? '');
  const hasCustomer = Boolean(input.hasCustomer || foldedCustomer.length > 0);
  const hasProject = Boolean(input.hasProject || foldedProject.length > 0);

  if (foldedTitle.length > 0) {
    let bestTemplate: SmeQuickTemplate | null = null;
    let bestScore = 0;
    let bestKeyword: string | null = null;

    for (const tpl of SME_QUICK_TEMPLATES) {
      let score = 0;
      let hitKeyword: string | null = null;
      for (const kw of tpl.recommendKeywords) {
        if (containsWholePhrase(foldedTitle, kw)) {
          const kwScore = kw.includes(' ') ? 3 : 2;
          if (kwScore > score) {
            score = kwScore;
            hitKeyword = kw;
          } else {
            score += 1;
          }
        }
      }
      if (score > 0 && hasCustomer && tpl.builtInTemplate === 'customer') {
        score += 1;
      }
      if (score > 0 && hasProject && tpl.id === 'project_progress') {
        score += 1;
      }
      if (score > bestScore) {
        bestScore = score;
        bestTemplate = tpl;
        bestKeyword = hitKeyword;
      }
    }

    if (bestTemplate && bestScore > 0) {
      return {
        templateId: bestTemplate.id,
        builtInTemplate: bestTemplate.builtInTemplate,
        reason: 'title_keyword',
        matchedKeyword: bestKeyword,
      };
    }
  }

  if (hasCustomer) {
    const tpl = getSmeQuickTemplate('sales_b2b_discovery');
    return {
      templateId: tpl.id,
      builtInTemplate: tpl.builtInTemplate,
      reason: 'customer_context',
      matchedKeyword: null,
    };
  }

  if (hasProject) {
    const tpl = getSmeQuickTemplate('project_progress');
    return {
      templateId: tpl.id,
      builtInTemplate: tpl.builtInTemplate,
      reason: 'project_context',
      matchedKeyword: null,
    };
  }

  const fallback = getSmeQuickTemplate('weekly_standup');
  return {
    templateId: fallback.id,
    builtInTemplate: fallback.builtInTemplate,
    reason: 'default',
    matchedKeyword: null,
  };
}

export interface NoteScaffoldBuildOutcome {
  readonly draft: string;
  readonly inserted: boolean;
  readonly alreadyPresent: boolean;
  readonly truncated: boolean;
  readonly limitReached: boolean;
  readonly charCount: number;
}

export function buildSmeTemplateNoteScaffold(input: {
  existingDraft: string | null | undefined;
  templateId: SmeQuickTemplateId;
  locale: Locale;
  maxChars?: number;
}): NoteScaffoldBuildOutcome {
  const maxChars =
    typeof input.maxChars === 'number' && Number.isFinite(input.maxChars) && input.maxChars > 0
      ? Math.floor(input.maxChars)
      : NOTES_BODY_MAX;
  const template = getSmeQuickTemplate(input.templateId);
  const label = smeQuickTemplateLabel(template, input.locale);
  const cues = smeQuickTemplateCues(template, input.locale);
  const header =
    input.locale === 'en' ? `[Note scaffold: ${label}]` : `[Khung ghi chú: ${label}]`;
  const scaffoldBlock = `${header}\n${cues.join('\n')}`;

  const rawExisting = sanitizeMultilineHermesText(input.existingDraft ?? '').trimEnd();
  const boundedExisting =
    countCodePoints(rawExisting) > maxChars
      ? truncateCodePointsSafe(rawExisting, maxChars)
      : rawExisting;

  if (boundedExisting.includes(header)) {
    return {
      draft: boundedExisting,
      inserted: false,
      alreadyPresent: true,
      truncated: false,
      limitReached: false,
      charCount: countCodePoints(boundedExisting),
    };
  }

  const separator = boundedExisting.length > 0 ? '\n\n' : '';
  const existingPoints = countCodePoints(boundedExisting);
  const sepPoints = separator.length;
  const remaining = maxChars - existingPoints - sepPoints;

  if (remaining < countCodePoints(header)) {
    return {
      draft: boundedExisting,
      inserted: false,
      alreadyPresent: false,
      truncated: true,
      limitReached: true,
      charCount: existingPoints,
    };
  }

  const blockPoints = countCodePoints(scaffoldBlock);
  const clippedBlock =
    blockPoints <= remaining ? scaffoldBlock : truncateCodePointsSafe(scaffoldBlock, remaining).trimEnd();
  const nextDraft = `${boundedExisting}${separator}${clippedBlock}`;
  return {
    draft: nextDraft,
    inserted: true,
    alreadyPresent: false,
    truncated: blockPoints > remaining,
    limitReached: false,
    charCount: countCodePoints(nextDraft),
  };
}

export interface ParsedSmeScaffoldSection {
  readonly heading: string;
  readonly cues: readonly string[];
}

/**
 * Parses a multi-line SME scaffold draft (built by `buildSmeTemplateNoteScaffold`) into
 * structured heading + cue lists so the live recording screen can display them as a clean
 * multi-line checklist without flattening newlines into the single-line quick-note input.
 */
export function parseSmeScaffoldSections(rawDraft: string | null | undefined): ParsedSmeScaffoldSection[] {
  const cleaned = sanitizeMultilineHermesText(rawDraft ?? '').trim();
  if (!cleaned) return [];
  const lines = cleaned.split('\n');
  const sections: { heading: string; cues: string[] }[] = [];
  let current: { heading: string; cues: string[] } | null = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      current = { heading: line.slice(1, -1).trim(), cues: [] };
      sections.push(current);
      continue;
    }
    const cueText = line.startsWith('- ') ? line.slice(2).trim() : line;
    if (!cueText) continue;
    if (!current) {
      current = { heading: '', cues: [] };
      sections.push(current);
    }
    current.cues.push(cueText);
  }
  return sections.filter((s) => s.cues.length > 0);
}

/**
 * Prefills a single selected scaffold cue into the live single-line quick-note draft so the user
 * can fill in a real note without unedited blank template prompts polluting bookmarks or Stop flush.
 */
export function prefillCueIntoNoteDraft(
  existingDraft: string | null | undefined,
  cueLine: string,
  maxChars: number,
): string {
  const cleanCue = sanitizeHermesDisplayLine(cueLine).replace(/^-\s*/, '').trim();
  const prefix = cleanCue ? `${cleanCue} ` : '';
  const current = sanitizeHermesDisplayLine(existingDraft ?? '').trim();
  if (!prefix) return truncateCodePointsSafe(current, maxChars);
  if (!current) return truncateCodePointsSafe(prefix, maxChars);
  if (current.includes(cleanCue)) return truncateCodePointsSafe(current, maxChars);
  return truncateCodePointsSafe(`${current} · ${prefix}`, maxChars);
}

// ---------------------------------------------------------------------------
// 2. 60-Second SME Owner Weekly Executive Summary (from DigestFacts)
// ---------------------------------------------------------------------------

export interface WeeklyExecutiveTopMeeting {
  readonly meetingId: string;
  readonly title: string;
  readonly dateIso: string;
  readonly decisionCount: number;
  readonly openItemCount: number;
  readonly overdueItemCount: number;
}

export interface WeeklyExecutiveSummary {
  readonly days: 7 | 14 | 30;
  readonly isPartial: boolean;
  readonly meetingsCount: number;
  readonly publishedDecisionsCount: number;
  readonly openItemsCount: number;
  readonly overdueItemsCount: number;
  readonly unassignedItemsCount: number;
  readonly assignedItemsCount: number;
  readonly topMeeting: WeeklyExecutiveTopMeeting | null;
  readonly highlightLines: readonly string[];
  readonly shareText: string;
  readonly generatedAtMs: number;
}

function vietnamYmdFromMs(ms: number): string {
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  const vn = new Date(safeMs + VIETNAM_UTC_OFFSET_MS);
  const y = String(vn.getUTCFullYear()).padStart(4, '0');
  const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vn.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function extractValidYmd(raw: unknown): string | null {
  const cleaned = sanitizeHermesDisplayLine(raw);
  if (cleaned.length === 0) return null;
  const match = ISO_YMD_PREFIX_RE.exec(cleaned);
  if (match?.[1] && match[2] && match[3]) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
      return null;
    }
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      !Number.isFinite(check.getTime()) ||
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() + 1 !== month ||
      check.getUTCDate() !== day
    ) {
      return null;
    }
    if (cleaned.length === 10) {
      return `${match[1]}-${match[2]}-${match[3]}`;
    }
  }
  const parsed = new Date(cleaned);
  if (!Number.isFinite(parsed.getTime())) return null;
  return vietnamYmdFromMs(parsed.getTime());
}

function isDigestItemOverdue(dueRaw: string | null, todayVnYmd: string): boolean {
  if (!dueRaw) return false;
  const dueYmd = extractValidYmd(dueRaw);
  if (!dueYmd) return false;
  return dueYmd < todayVnYmd;
}

export function computeWeeklyExecutiveSummary(input: {
  facts: DigestFacts | null | undefined;
  locale: Locale;
  nowMs?: number;
}): WeeklyExecutiveSummary | null {
  const { facts, locale } = input;
  if (!facts || facts.empty || !Array.isArray(facts.meetings) || facts.meetings.length === 0) {
    return null;
  }

  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const todayVnYmd = vietnamYmdFromMs(nowMs);
  const safeDays: 7 | 14 | 30 = facts.days === 14 ? 14 : facts.days === 30 ? 30 : 7;

  let publishedDecisionsCount = 0;
  let openItemsCount = 0;
  let overdueItemsCount = 0;
  let unassignedItemsCount = 0;
  let topCandidate: {
    meeting: WeeklyExecutiveTopMeeting;
    score: number;
    startedAtMs: number;
  } | null = null;
  let firstDecisionLine = '';
  let firstOverdueTitle = '';

  for (const meeting of facts.meetings) {
    const decisions = Array.isArray(meeting.decisions) ? meeting.decisions : [];
    const items = Array.isArray(meeting.items) ? meeting.items : [];
    const decisionCount = decisions.length;
    const openCount = items.length;
    let meetingOverdue = 0;

    publishedDecisionsCount += decisionCount;
    openItemsCount += openCount;

    if (!firstDecisionLine) {
      for (const dec of decisions) {
        const cleanDec = scrubExecutiveShareLine(dec, 140);
        if (cleanDec) {
          firstDecisionLine = cleanDec;
          break;
        }
      }
    }

    for (const item of items) {
      if (item.assigned !== true) {
        unassignedItemsCount += 1;
      }
      const dueRaw = digestItemDueDate(item);
      if (isDigestItemOverdue(dueRaw, todayVnYmd)) {
        overdueItemsCount += 1;
        meetingOverdue += 1;
        if (!firstOverdueTitle) {
          firstOverdueTitle = scrubExecutiveShareLine(item.title, 120);
        }
      }
    }

    const cleanTitle =
      scrubExecutiveShareLine(meeting.title, 120) ||
      (locale === 'en' ? 'Untitled meeting' : 'Cuộc họp chưa đặt tên');
    const cleanDateIso = sanitizeHermesDisplayLine(meeting.startedAt);
    const parsedTime = Date.parse(cleanDateIso);
    const startedAtMs = Number.isFinite(parsedTime) ? parsedTime : 0;
    const activityScore = meetingOverdue * 3 + decisionCount * 2 + openCount;

    const currentTop: WeeklyExecutiveTopMeeting = {
      meetingId: sanitizeHermesDisplayLine(meeting.meetingId),
      title: cleanTitle,
      dateIso: cleanDateIso,
      decisionCount,
      openItemCount: openCount,
      overdueItemCount: meetingOverdue,
    };

    if (
      !topCandidate ||
      activityScore > topCandidate.score ||
      (activityScore === topCandidate.score && startedAtMs > topCandidate.startedAtMs) ||
      (activityScore === topCandidate.score &&
        startedAtMs === topCandidate.startedAtMs &&
        currentTop.meetingId.localeCompare(topCandidate.meeting.meetingId) < 0)
    ) {
      topCandidate = {
        meeting: currentTop,
        score: activityScore,
        startedAtMs,
      };
    }
  }

  const isPartial = Boolean(facts.cut);
  const meetingsCount = facts.meetings.length;
  const assignedItemsCount = Math.max(0, openItemsCount - unassignedItemsCount);
  const topMeeting = topCandidate?.meeting ?? null;

  const highlightLines: string[] = [];
  if (firstDecisionLine) {
    highlightLines.push(
      locale === 'en'
        ? `Key decision: ${firstDecisionLine}`
        : `Quyết định nổi bật: ${firstDecisionLine}`,
    );
  }
  if (overdueItemsCount > 0) {
    highlightLines.push(
      locale === 'en'
        ? `Needs immediate follow-up: ${overdueItemsCount} overdue item(s)${firstOverdueTitle ? ` (${firstOverdueTitle})` : ''}.`
        : `Cần xử lý gấp: ${overdueItemsCount} đầu việc quá hạn${firstOverdueTitle ? ` (${firstOverdueTitle})` : ''}.`,
    );
  }
  if (unassignedItemsCount > 0) {
    highlightLines.push(
      locale === 'en'
        ? `Unassigned workload: ${unassignedItemsCount} open item(s) still need an owner.`
        : `Chưa phân công: ${unassignedItemsCount} đầu việc mở chưa có người phụ trách.`,
    );
  }

  const decisionsLabel =
    isPartial && publishedDecisionsCount >= 30
      ? `${publishedDecisionsCount}+`
      : String(publishedDecisionsCount);
  const openItemsLabel =
    isPartial && openItemsCount >= 30 ? `${openItemsCount}+` : String(openItemsCount);

  const shareLines: string[] = [];
  if (locale === 'en') {
    shareLines.push(`60-Second Executive Meetings Summary (Last ${safeDays} days)`);
    shareLines.push(
      `- Meetings with decisions/open items: ${meetingsCount} | Published decisions: ${decisionsLabel}`,
    );
    shareLines.push(
      `- Open items: ${openItemsLabel} (Overdue: ${overdueItemsCount}, Unassigned: ${unassignedItemsCount})`,
    );
    if (isPartial) {
      shareLines.push(
        '- Note: partial summary (capped at latest 30 decisions / 30 open items); actual totals may be higher.',
      );
    }
    if (topMeeting) {
      shareLines.push(
        `- Top meeting: ${topMeeting.title} (${topMeeting.decisionCount} decisions, ${topMeeting.openItemCount} open)`,
      );
    }
    for (const line of highlightLines.slice(0, 3)) {
      shareLines.push(`- ${line}`);
    }
  } else {
    shareLines.push(`Tóm tắt điều hành cuộc họp 60 giây (${safeDays} ngày qua)`);
    shareLines.push(
      `- Cuộc họp có quyết định/việc mở: ${meetingsCount} | Quyết định đã xuất bản: ${decisionsLabel}`,
    );
    shareLines.push(
      `- Việc còn mở: ${openItemsLabel} (Quá hạn: ${overdueItemsCount}, Chưa giao: ${unassignedItemsCount})`,
    );
    if (isPartial) {
      shareLines.push(
        '- Lưu ý: số liệu chưa đầy đủ (giới hạn 30 quyết định / 30 việc mở gần nhất); tổng thực tế có thể cao hơn.',
      );
    }
    if (topMeeting) {
      shareLines.push(
        `- Cuộc họp nổi bật: ${topMeeting.title} (${topMeeting.decisionCount} quyết định, ${topMeeting.openItemCount} việc mở)`,
      );
    }
    for (const line of highlightLines.slice(0, 3)) {
      shareLines.push(`- ${line}`);
    }
  }

  const shareText = scrubExecutiveShareText(shareLines.join('\n'));

  return {
    days: safeDays,
    isPartial,
    meetingsCount,
    publishedDecisionsCount,
    openItemsCount,
    overdueItemsCount,
    unassignedItemsCount,
    assignedItemsCount,
    topMeeting,
    highlightLines: highlightLines.slice(0, 3).map((line) => scrubExecutiveShareLine(line, 180)),
    shareText,
    generatedAtMs: nowMs,
  };
}

// ---------------------------------------------------------------------------
// 3. Deterministic 0-100 Sales/CS Call Quality Scorecard Rubric
// ---------------------------------------------------------------------------

export const SCORECARD_RUBRIC_IDS = ['sales_bant_vn', 'cs_renewal', 'general'] as const;
export type ScorecardRubricId = (typeof SCORECARD_RUBRIC_IDS)[number];

export type ScorecardManualOverride = 'pass' | 'needs_work';
export type ScorecardGrade = 'A' | 'B' | 'C' | 'D';

export interface ScorecardLinkInput {
  readonly kind: string;
  readonly name?: string | null;
}

interface RubricCriterionSpec {
  readonly id: string;
  readonly weight: number;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly hintVi: string;
  readonly hintEn: string;
  readonly keywords: readonly string[];
  readonly accentedKeywords?: readonly string[];
  readonly fallbackKind:
    | 'none'
    | 'decisions'
    | 'actions_with_due'
    | 'actions_any'
    | 'summary'
    | 'balanced_speakers'
    | 'deal_or_party_link'
    | 'question_or_risk';
}

function isWordBoundaryCharCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x00c0 && code <= 0x024f) ||
    (code >= 0x1e00 && code <= 0x1eff)
  );
}

/**
 * Hermes-safe whole-word/phrase boundary matcher (zero ES2018 escapes, zero lookbehinds).
 * Prevents substring false positives like `'hen'` matching `'when'` or `'roi'` matching `'rồi'`.
 */
export function containsWholePhrase(haystack: string, rawPhrase: string): boolean {
  const phrase = rawPhrase.trim();
  if (!haystack || !phrase) return false;
  let pos = 0;
  while (pos <= haystack.length - phrase.length) {
    const idx = haystack.indexOf(phrase, pos);
    if (idx === -1) return false;
    const beforeOk = idx === 0 || !isWordBoundaryCharCode(haystack.charCodeAt(idx - 1));
    const endIdx = idx + phrase.length;
    const afterOk = endIdx === haystack.length || !isWordBoundaryCharCode(haystack.charCodeAt(endIdx));
    if (beforeOk && afterOk) return true;
    pos = idx + 1;
  }
  return false;
}

function normalizeAccentedMatchText(raw: unknown): string {
  return sanitizeHermesDisplayLine(raw).normalize('NFC').toLowerCase();
}

/**
 * Computes a scorecard-specific content signature from transcript segment text & timestamps only,
 * intentionally excluding `speakerLabel` and `stage` so speaker renames or draft->published
 * transitions never wipe private coaching notes or overrides, while text redaction invalidates them.
 */
export function buildScorecardTranscriptSignature(
  transcript: { readonly segments?: readonly MeetingTranscriptSegment[] } | null | undefined,
): string {
  if (!transcript || !Array.isArray(transcript.segments)) return 'none';
  const segs = transcript.segments;
  if (segs.length === 0) return 'none';
  let hash = 2166136261;
  const mix = (text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  };
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (!seg) continue;
    const sec = segmentStartSeconds(seg);
    mix(sec !== null ? String(sec) : '');
    mix('\u001f');
    mix(sanitizeHermesDisplayLine(seg.text));
    mix('\u001e');
  }
  return `text:${segs.length}:${(hash >>> 0).toString(16)}`;
}

export type ScorecardLinksQueryCacheLike = Partial<
  Pick<QueryClient, 'getQueryData' | 'getQueryCache'>
>;

export function extractScorecardLinksFromSnapshot(
  rawSnapshot: unknown,
): readonly ScorecardLinkInput[] | undefined {
  if (rawSnapshot && typeof rawSnapshot === 'object' && 'links' in rawSnapshot) {
    const links = (rawSnapshot as { links?: unknown }).links;
    if (Array.isArray(links)) {
      return links as readonly ScorecardLinkInput[];
    }
  }
  return undefined;
}

export function readScorecardLinksFromQueryClient(
  qc: ScorecardLinksQueryCacheLike | null | undefined,
  scope: { serverUrl: string; orgSlug: string; userId: string | null; meetingId: string },
  fallback: readonly ScorecardLinkInput[] | null | undefined,
): readonly ScorecardLinkInput[] | null {
  const raw =
    typeof qc?.getQueryData === 'function'
      ? qc.getQueryData([
          'meetings',
          'links',
          scope.serverUrl,
          scope.orgSlug,
          scope.userId ?? '',
          scope.meetingId,
        ])
      : undefined;
  const liveLinks = extractScorecardLinksFromSnapshot(raw);
  if (liveLinks !== undefined) {
    return liveLinks;
  }
  return fallback ?? null;
}

/**
 * Subscribes strictly to settled data mutations (`removed` or `updated` with `action.type === 'success'`)
 * on the `['meetings', 'links', ...]` cache key, ignoring observer/options events to avoid re-render loops.
 */
export function subscribeScorecardLinksCache(
  qc: ScorecardLinksQueryCacheLike | null | undefined,
  scope: { serverUrl: string; orgSlug: string; userId: string | null; meetingId: string },
  onLinksChange: () => void,
): (() => void) | undefined {
  if (typeof qc?.getQueryCache !== 'function') return undefined;
  const cache = qc.getQueryCache();
  if (!cache || typeof cache.subscribe !== 'function') return undefined;
  const targetUser = scope.userId ?? '';
  let lastLinksRef: readonly ScorecardLinkInput[] | undefined = extractScorecardLinksFromSnapshot(
    typeof qc.getQueryData === 'function'
      ? qc.getQueryData([
          'meetings',
          'links',
          scope.serverUrl,
          scope.orgSlug,
          targetUser,
          scope.meetingId,
        ])
      : undefined,
  );

  return cache.subscribe((event) => {
    const isRemoved = event.type === 'removed';
    const isSuccessUpdate = event.type === 'updated' && event.action.type === 'success';
    if (!isRemoved && !isSuccessUpdate) {
      return;
    }
    const key = event.query.queryKey;
    if (
      !Array.isArray(key) ||
      key.length !== 6 ||
      key[0] !== 'meetings' ||
      key[1] !== 'links' ||
      key[2] !== scope.serverUrl ||
      key[3] !== scope.orgSlug ||
      key[4] !== targetUser ||
      key[5] !== scope.meetingId
    ) {
      return;
    }
    const nextLinksRef = isRemoved
      ? undefined
      : extractScorecardLinksFromSnapshot(event.query.state.data);
    if (nextLinksRef === lastLinksRef) {
      return;
    }
    lastLinksRef = nextLinksRef;
    onLinksChange();
  });
}

interface ScorecardRubricDefinition {
  readonly id: ScorecardRubricId;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly criteria: readonly RubricCriterionSpec[];
}

const SCORECARD_RUBRICS: Readonly<Record<ScorecardRubricId, ScorecardRubricDefinition>> = {
  sales_bant_vn: {
    id: 'sales_bant_vn',
    labelVi: 'Sales B2B (BANT-VN)',
    labelEn: 'Sales B2B (BANT-VN)',
    criteria: [
      {
        id: 'need_pain',
        weight: 25,
        labelVi: 'Nhu cầu & nỗi đau khách hàng',
        labelEn: 'Customer needs & pain points',
        hintVi: 'Làm rõ bài toán hiện tại và mục tiêu khách muốn giải quyết.',
        hintEn: 'Clarify current pain points and desired business outcomes.',
        keywords: [
          'nhu cau',
          'noi dau',
          'van de',
          'kho khan',
          'muc tieu',
          'yeu cau',
          'mong muon',
          'toi uu',
          'pain',
          'challenge',
          'need',
          'problem',
        ],
        fallbackKind: 'summary',
      },
      {
        id: 'budget_pricing',
        weight: 20,
        labelVi: 'Ngân sách & báo giá',
        labelEn: 'Budget & pricing alignment',
        hintVi: 'Trao đổi ngân sách dự kiến, gói dịch vụ hoặc điều kiện thanh toán.',
        hintEn: 'Discuss expected budget, package pricing, or payment terms.',
        keywords: [
          'ngan sach',
          'bao gia',
          'chi phi',
          'don gia',
          'gia goi',
          'chiet khau',
          'thanh toan',
          'trieu',
          'ty dong',
          'vnd',
          'budget',
          'pricing',
          'quote',
          'cost',
        ],
        fallbackKind: 'none',
      },
      {
        id: 'authority_decision',
        weight: 20,
        labelVi: 'Người quyết định & quy trình duyệt',
        labelEn: 'Decision maker & approval process',
        hintVi: 'Xác định ai duyệt ngân sách/hợp đồng và các bước trình ký.',
        hintEn: 'Identify who approves budget/contract and the sign-off steps.',
        keywords: [
          'giam doc',
          'quyet dinh',
          'phe duyet',
          'trinh ky',
          'ban lanh dao',
          'chu doanh nghiep',
          'sep',
          'ceo',
          'cfo',
          'decision maker',
          'approval',
          'sign off',
        ],
        fallbackKind: 'decisions',
      },
      {
        id: 'timeline_urgency',
        weight: 15,
        labelVi: 'Mốc thời gian & tiến độ',
        labelEn: 'Timeline & urgency',
        hintVi: 'Chốt thời điểm dự kiến triển khai hoặc hạn ra quyết định.',
        hintEn: 'Confirm target go-live date or decision deadline.',
        keywords: [
          'khi nao',
          'thoi han',
          'tuan nay',
          'tuan sau',
          'thang nay',
          'thang sau',
          'quy 1',
          'quy 2',
          'quy 3',
          'quy 4',
          'dau quy',
          'cuoi quy',
          'trien khai',
          'deadline',
          'timeline',
          'go live',
          'ngay mai',
          'thu 2',
          'thu 3',
          'thu 4',
          'thu 5',
          'thu 6',
        ],
        fallbackKind: 'actions_with_due',
      },
      {
        id: 'next_step_commitment',
        weight: 20,
        labelVi: 'Bước tiếp theo & phân công rõ',
        labelEn: 'Clear next step & owner',
        hintVi: 'Có đầu việc cụ thể (gửi báo giá, demo, hẹn ký) kèm người phụ trách.',
        hintEn: 'Commit to concrete next steps with owner and target timing.',
        keywords: [
          'buoc tiep theo',
          'gui bao gia',
          'gui hop dong',
          'hen gap',
          'follow up',
          'cam ket',
          'xac nhan lai',
          'next step',
        ],
        fallbackKind: 'actions_any',
      },
    ],
  },
  cs_renewal: {
    id: 'cs_renewal',
    labelVi: 'CSKH & Gia hạn',
    labelEn: 'CS & Renewal',
    criteria: [
      {
        id: 'usage_health',
        weight: 20,
        labelVi: 'Tình hình sử dụng & hài lòng',
        labelEn: 'Usage health & satisfaction',
        hintVi: 'Đánh giá mức độ áp dụng thực tế và phản hồi từ đội ngũ khách hàng.',
        hintEn: 'Review real adoption and team satisfaction feedback.',
        keywords: [
          'su dung',
          'hai long',
          'trai nghiem',
          'phan hoi',
          'on dinh',
          'adoption',
          'usage',
          'feedback',
          'satisfaction',
        ],
        fallbackKind: 'summary',
      },
      {
        id: 'issue_risk',
        weight: 25,
        labelVi: 'Rà soát vướng mắc & rủi ro',
        labelEn: 'Issues & churn risk review',
        hintVi: 'Chủ động phát hiện lỗi, điểm nghẽn hoặc nguy cơ rời bỏ.',
        hintEn: 'Surface blockers, complaints, or renewal churn risks early.',
        keywords: [
          'vuong mac',
          'khieu nai',
          'cham tre',
          'rui ro',
          'ho tro',
          'huy goi',
          'issue',
          'blocker',
          'risk',
          'churn',
          'support',
        ],
        accentedKeywords: ['lỗi', 'chậm', 'trễ'],
        fallbackKind: 'question_or_risk',
      },
      {
        id: 'value_roi',
        weight: 20,
        labelVi: 'Giá trị & kết quả đạt được',
        labelEn: 'Value & ROI achieved',
        hintVi: 'Nhắc lại hiệu quả cụ thể (tiết kiệm giờ, tăng doanh thu/tỷ lệ chốt).',
        hintEn: 'Reinforce measurable outcomes delivered to the customer.',
        keywords: [
          'ket qua',
          'hieu qua',
          'tiet kiem',
          'gia tri',
          'loi ich',
          'hieu suat',
          'tang truong',
          'value',
          'outcome',
        ],
        accentedKeywords: ['roi'],
        fallbackKind: 'decisions',
      },
      {
        id: 'renewal_expansion',
        weight: 15,
        labelVi: 'Kế hoạch gia hạn / mở rộng',
        labelEn: 'Renewal / expansion path',
        hintVi: 'Xác nhận thời điểm gia hạn hợp đồng hoặc nhu cầu nâng cấp.',
        hintEn: 'Confirm renewal timeline or expansion opportunities.',
        keywords: [
          'gia han',
          'nang cap',
          'mo rong',
          'them user',
          'goi moi',
          'hop dong',
          'renewal',
          'expand',
          'upsell',
        ],
        fallbackKind: 'deal_or_party_link',
      },
      {
        id: 'followup_owner',
        weight: 20,
        labelVi: 'Cam kết xử lý & đầu mối',
        labelEn: 'Follow-up commitment & owner',
        hintVi: 'Gắn rõ người xử lý yêu cầu hỗ trợ và lịch cập nhật lại khách.',
        hintEn: 'Assign clear owner and follow-up date for support items.',
        keywords: [
          'xu ly',
          'dau moi',
          'cap nhat lai',
          'cam ket',
          'hen gap',
          'hen goi',
          'hen lai',
          'dat lich',
          'follow up',
          'ticket',
          'phu trach',
        ],
        fallbackKind: 'actions_any',
      },
    ],
  },
  general: {
    id: 'general',
    labelVi: 'Tổng quát',
    labelEn: 'General',
    criteria: [
      {
        id: 'agenda_objective',
        weight: 20,
        labelVi: 'Mục tiêu & phạm vi cuộc họp',
        labelEn: 'Clear objective & scope',
        hintVi: 'Nêu rõ mục tiêu buổi họp và các nội dung trọng tâm cần giải quyết.',
        hintEn: 'State meeting goal and key topics clearly.',
        keywords: [
          'muc tieu',
          'chuong trinh',
          'noi dung',
          'pham vi',
          'hom nay',
          'agenda',
          'objective',
          'goal',
        ],
        fallbackKind: 'summary',
      },
      {
        id: 'balanced_discussion',
        weight: 20,
        labelVi: 'Trao đổi đa chiều',
        labelEn: 'Balanced participation',
        hintVi: 'Có sự tham gia đóng góp từ nhiều thành viên thay vì độc thoại.',
        hintEn: 'Multiple participants contribute instead of a single monologue.',
        keywords: ['y kien', 'de xuat', 'gop y', 'thao luan', 'feedback'],
        fallbackKind: 'balanced_speakers',
      },
      {
        id: 'decisions_recorded',
        weight: 20,
        labelVi: 'Quyết định được chốt rõ',
        labelEn: 'Clear decisions captured',
        hintVi: 'Chốt các điểm thống nhất để cả nhóm bám theo sau họp.',
        hintEn: 'Capture explicit decisions everyone aligns on.',
        keywords: [
          'chot',
          'thong nhat',
          'quyet dinh',
          'dong y',
          'duyet',
          'agreed',
          'decided',
          'decision',
        ],
        fallbackKind: 'decisions',
      },
      {
        id: 'risks_questions',
        weight: 20,
        labelVi: 'Làm rõ câu hỏi & rủi ro',
        labelEn: 'Open questions & risks',
        hintVi: 'Đặt câu hỏi kiểm chứng và nêu sớm các điểm có thể gây chậm trễ.',
        hintEn: 'Surface clarifying questions and execution risks early.',
        keywords: [
          'rui ro',
          'luu y',
          'vuong mac',
          'can hoi',
          'de phong',
          'risk',
          'question',
          'blocker',
        ],
        fallbackKind: 'question_or_risk',
      },
      {
        id: 'actions_owners',
        weight: 20,
        labelVi: 'Phân công việc & thời hạn',
        labelEn: 'Action items & deadlines',
        hintVi: 'Mỗi đầu việc sau họp có người phụ trách và mốc hoàn thành.',
        hintEn: 'Assign post-meeting action items with owners and due dates.',
        keywords: [
          'phu trach',
          'hoan thanh',
          'thoi han',
          'deadline',
          'dau viec',
          'action',
          'follow up',
        ],
        fallbackKind: 'actions_any',
      },
    ],
  },
};

export const SCORECARD_ALL_CRITERION_IDS: readonly string[] = Array.from(
  new Set(
    SCORECARD_RUBRIC_IDS.flatMap((id) => SCORECARD_RUBRICS[id].criteria.map((c) => c.id)),
  ),
);

export function isScorecardRubricId(raw: unknown): raw is ScorecardRubricId {
  return raw === 'sales_bant_vn' || raw === 'cs_renewal' || raw === 'general';
}

export function scorecardRubricLabel(rubricId: ScorecardRubricId, locale: Locale): string {
  const def = SCORECARD_RUBRICS[rubricId];
  return locale === 'en' ? def.labelEn : def.labelVi;
}

export function selectDefaultScorecardRubric(input: {
  meetingTitle?: string | null;
  summaryTemplate?: string | null;
  links?: readonly ScorecardLinkInput[] | null;
}): {
  readonly rubricId: ScorecardRubricId;
  readonly reason: 'deal_link' | 'title_sales' | 'title_cs' | 'party_link' | 'template' | 'default';
} {
  const links = Array.isArray(input.links) ? input.links : [];
  const hasDealLink = links.some((link) => link?.kind === 'deal');
  const hasPartyLink = links.some((link) => link?.kind === 'party');
  const foldedTitle = foldVietnameseAscii(input.meetingTitle ?? '');

  const csCues = [
    'cskh',
    'cham soc',
    'gia han',
    'khieu nai',
    'bao hanh',
    'ho tro',
    'renewal',
    'onboarding',
    'support',
    'customer success',
    'qbr',
  ];
  const salesCues = [
    'sales',
    'ban hang',
    'khao sat',
    'bao gia',
    'hop dong',
    'chot deal',
    'chot don',
    'demo',
    'tu van',
    'discovery',
    'quote',
    'proposal',
  ];

  const isCsTitle = csCues.some((cue) => containsWholePhrase(foldedTitle, cue));
  const isSalesTitle = salesCues.some((cue) => containsWholePhrase(foldedTitle, cue));

  if (isCsTitle && !hasDealLink) {
    return { rubricId: 'cs_renewal', reason: 'title_cs' };
  }
  if (hasDealLink) {
    return { rubricId: 'sales_bant_vn', reason: 'deal_link' };
  }
  if (isSalesTitle) {
    return { rubricId: 'sales_bant_vn', reason: 'title_sales' };
  }
  if (isCsTitle) {
    return { rubricId: 'cs_renewal', reason: 'title_cs' };
  }
  if (hasPartyLink) {
    return { rubricId: 'sales_bant_vn', reason: 'party_link' };
  }
  if (input.summaryTemplate === 'customer') {
    return { rubricId: 'sales_bant_vn', reason: 'template' };
  }
  return { rubricId: 'general', reason: 'default' };
}

export interface ComputedScorecardCriterion {
  readonly id: string;
  readonly weight: number;
  readonly label: string;
  readonly hint: string;
  readonly autoStatus: ScorecardManualOverride;
  readonly override: ScorecardManualOverride | null;
  readonly effectiveStatus: ScorecardManualOverride;
  readonly earnedPoints: number;
  readonly jumpSeconds: number | null;
  readonly clockLabel: string | null;
  readonly evidenceSnippet: string | null;
}

export interface ComputedCallScorecard {
  readonly rubricId: ScorecardRubricId;
  readonly rubricLabel: string;
  readonly score: number;
  readonly grade: ScorecardGrade;
  readonly gradeLabel: string;
  readonly passedCount: number;
  readonly totalCriteria: number;
  readonly hasTranscriptData: boolean;
  readonly hasAnyOverrides: boolean;
  readonly criteria: readonly ComputedScorecardCriterion[];
}

function gradeForScore(score: number, locale: Locale): { grade: ScorecardGrade; label: string } {
  if (score >= 85) {
    return { grade: 'A', label: locale === 'en' ? 'Excellent' : 'Xuất sắc' };
  }
  if (score >= 70) {
    return { grade: 'B', label: locale === 'en' ? 'Strong' : 'Tốt' };
  }
  if (score >= 50) {
    return { grade: 'C', label: locale === 'en' ? 'Fair' : 'Trung bình' };
  }
  return { grade: 'D', label: locale === 'en' ? 'Needs work' : 'Cần cải thiện' };
}

function segmentStartSeconds(seg: MeetingTranscriptSegment): number | null {
  if (
    typeof seg.startSeconds === 'number' &&
    Number.isFinite(seg.startSeconds) &&
    seg.startSeconds >= 0
  ) {
    return Math.floor(seg.startSeconds);
  }
  return null;
}

function activeItemsFromResults(results: MeetingResults | null | undefined): MeetingActionItem[] {
  if (!results || !Array.isArray(results.items)) return [];
  return results.items.filter((item) => item && item.status !== 'dismissed');
}

function decisionsFromResults(results: MeetingResults | null | undefined): string[] {
  if (!results) return [];
  const pub = Array.isArray(results.published?.decisions) ? results.published.decisions : [];
  if (pub.length > 0) return pub;
  const draft = Array.isArray(results.draft?.decisions) ? results.draft.decisions : [];
  return draft;
}

function summaryFromResults(results: MeetingResults | null | undefined): string {
  if (!results) return '';
  return sanitizeHermesDisplayLine(results.published?.summary ?? results.draft?.summary ?? '');
}

export function computeCallScorecard(input: {
  rubricId: ScorecardRubricId;
  transcriptSegments: readonly MeetingTranscriptSegment[];
  results: MeetingResults | null | undefined;
  links?: readonly ScorecardLinkInput[] | null;
  overrides?: Readonly<Record<string, ScorecardManualOverride>> | null;
  locale: Locale;
}): ComputedCallScorecard {
  const { rubricId, results, locale } = input;
  const rubric = SCORECARD_RUBRICS[rubricId];
  const segments = Array.isArray(input.transcriptSegments) ? input.transcriptSegments : [];
  const links = Array.isArray(input.links) ? input.links : [];
  const overrides = input.overrides ?? {};

  const foldedSegments = segments.map((seg) => ({
    seg,
    folded: foldVietnameseAscii(seg.text),
    accented: normalizeAccentedMatchText(seg.text),
    seconds: segmentStartSeconds(seg),
  }));

  const speakerCounts = new Map<string, number>();
  for (const seg of segments) {
    const speaker = sanitizeHermesDisplayLine(seg.speakerLabel || '');
    if (speaker) {
      speakerCounts.set(speaker, (speakerCounts.get(speaker) ?? 0) + 1);
    }
  }
  const distinctSpeakers = speakerCounts.size;
  let maxSpeakerCount = 0;
  for (const count of speakerCounts.values()) {
    if (count > maxSpeakerCount) maxSpeakerCount = count;
  }
  const hasBalancedSpeakers =
    distinctSpeakers >= 2 &&
    (segments.length < 4 || maxSpeakerCount / Math.max(1, segments.length) <= 0.9);

  const activeItems = activeItemsFromResults(results);
  const decisions = decisionsFromResults(results);
  const summaryText = summaryFromResults(results);
  const foldedSummary = foldVietnameseAscii(summaryText);
  const accentedSummary = normalizeAccentedMatchText(summaryText);
  const hasDealOrPartyLink = links.some((l) => l?.kind === 'deal' || l?.kind === 'party');

  let score = 0;
  let passedCount = 0;
  let hasAnyOverrides = false;

  const computedCriteria: ComputedScorecardCriterion[] = rubric.criteria.map((spec) => {
    let matchedSeconds: number | null = null;
    let evidenceSnippet: string | null = null;
    let autoPass = false;

    for (const entry of foldedSegments) {
      if (entry.folded.length === 0) continue;
      const hit =
        spec.keywords.some((kw) => containsWholePhrase(entry.folded, kw)) ||
        (spec.accentedKeywords !== undefined &&
          spec.accentedKeywords.some((kw) => containsWholePhrase(entry.accented, kw)));
      if (hit) {
        autoPass = true;
        matchedSeconds = entry.seconds;
        evidenceSnippet = scrubExecutiveShareLine(entry.seg.text, 140) || null;
        break;
      }
    }

    if (!autoPass && spec.fallbackKind === 'question_or_risk') {
      for (const entry of foldedSegments) {
        if (entry.seg.text.includes('?')) {
          autoPass = true;
          matchedSeconds = entry.seconds;
          evidenceSnippet = scrubExecutiveShareLine(entry.seg.text, 140) || null;
          break;
        }
      }
    }

    if (!autoPass && spec.fallbackKind === 'balanced_speakers' && hasBalancedSpeakers) {
      autoPass = true;
      matchedSeconds = foldedSegments[0]?.seconds ?? null;
      evidenceSnippet =
        locale === 'en'
          ? `${distinctSpeakers} speakers participated in the discussion.`
          : `${distinctSpeakers} người tham gia trao đổi trong cuộc họp.`;
    }

    if (!autoPass && spec.fallbackKind === 'decisions' && decisions.length > 0) {
      autoPass = true;
      evidenceSnippet = scrubExecutiveShareLine(decisions[0], 140) || null;
    }

    if (!autoPass && spec.fallbackKind === 'actions_with_due') {
      const dated = activeItems.find(
        (item) =>
          (typeof item.whenDate === 'string' && item.whenDate.trim().length > 0) ||
          (typeof item.when === 'string' && item.when.trim().length > 0),
      );
      if (dated) {
        autoPass = true;
        matchedSeconds =
          typeof dated.transcriptSeconds === 'number' &&
          Number.isFinite(dated.transcriptSeconds) &&
          dated.transcriptSeconds >= 0
            ? Math.floor(dated.transcriptSeconds)
            : null;
        evidenceSnippet = scrubExecutiveShareLine(dated.title, 140) || null;
      }
    }

    if (!autoPass && spec.fallbackKind === 'actions_any' && activeItems.length > 0) {
      const firstItem = activeItems[0]!;
      autoPass = true;
      matchedSeconds =
        typeof firstItem.transcriptSeconds === 'number' &&
        Number.isFinite(firstItem.transcriptSeconds) &&
        firstItem.transcriptSeconds >= 0
          ? Math.floor(firstItem.transcriptSeconds)
          : null;
      evidenceSnippet = scrubExecutiveShareLine(firstItem.title, 140) || null;
    }

    if (!autoPass && spec.fallbackKind === 'summary' && summaryText.length >= 20) {
      const summaryHit =
        spec.id === 'agenda_objective' ||
        spec.keywords.some((kw) => containsWholePhrase(foldedSummary, kw)) ||
        (spec.accentedKeywords !== undefined &&
          spec.accentedKeywords.some((kw) => containsWholePhrase(accentedSummary, kw)));
      if (summaryHit) {
        autoPass = true;
        evidenceSnippet = scrubExecutiveShareLine(summaryText, 140) || null;
      }
    }

    if (!autoPass && spec.fallbackKind === 'deal_or_party_link' && hasDealOrPartyLink) {
      autoPass = true;
      evidenceSnippet =
        locale === 'en'
          ? 'Linked CRM deal or customer context attached.'
          : 'Đã gắn liên kết cơ hội hoặc khách hàng CRM.';
    }

    const rawOverride = overrides[spec.id];
    const override: ScorecardManualOverride | null =
      rawOverride === 'pass' || rawOverride === 'needs_work' ? rawOverride : null;
    if (override !== null) hasAnyOverrides = true;

    const autoStatus: ScorecardManualOverride = autoPass ? 'pass' : 'needs_work';
    const effectiveStatus: ScorecardManualOverride = override ?? autoStatus;
    const earnedPoints = effectiveStatus === 'pass' ? spec.weight : 0;
    score += earnedPoints;
    if (effectiveStatus === 'pass') passedCount += 1;

    const formattedClock = matchedSeconds !== null ? formatTranscriptClock(matchedSeconds) : null;

    return {
      id: spec.id,
      weight: spec.weight,
      label: locale === 'en' ? spec.labelEn : spec.labelVi,
      hint: locale === 'en' ? spec.hintEn : spec.hintVi,
      autoStatus,
      override,
      effectiveStatus,
      earnedPoints,
      jumpSeconds: matchedSeconds,
      clockLabel: formattedClock ? `[${formattedClock}]` : null,
      evidenceSnippet,
    };
  });

  const clampedScore = Math.min(100, Math.max(0, Math.round(score)));
  const gradeInfo = gradeForScore(clampedScore, locale);

  return {
    rubricId,
    rubricLabel: locale === 'en' ? rubric.labelEn : rubric.labelVi,
    score: clampedScore,
    grade: gradeInfo.grade,
    gradeLabel: gradeInfo.label,
    passedCount,
    totalCriteria: computedCriteria.length,
    hasTranscriptData: segments.length > 0,
    hasAnyOverrides,
    criteria: computedCriteria,
  };
}

export function formatCallScorecardShareText(input: {
  meetingTitle: string | null | undefined;
  scorecard: ComputedCallScorecard;
  coachingNote?: string | null;
  locale: Locale;
}): string {
  const { scorecard, locale } = input;
  const cleanTitle =
    scrubExecutiveShareLine(input.meetingTitle, 140) ||
    (locale === 'en' ? 'Meeting Call Scorecard' : 'Chấm điểm chất lượng cuộc họp');
  const lines: string[] = [];

  if (locale === 'en') {
    lines.push(`Call Quality Scorecard: ${cleanTitle}`);
    lines.push(
      `Rubric: ${scorecard.rubricLabel} | Score: ${scorecard.score}/100 (Grade ${scorecard.grade} - ${scorecard.gradeLabel})`,
    );
    lines.push(`Checklist (${scorecard.passedCount}/${scorecard.totalCriteria} passed):`);
    for (const criterion of scorecard.criteria) {
      const tag = criterion.effectiveStatus === 'pass' ? '[Pass]' : '[Needs work]';
      const clock = criterion.clockLabel ? ` ${criterion.clockLabel}` : '';
      lines.push(`- ${tag} ${criterion.label} (${criterion.earnedPoints}/${criterion.weight})${clock}`);
    }
    const cleanNote = scrubExecutiveShareText(input.coachingNote ?? '');
    if (cleanNote) {
      lines.push('');
      lines.push(`Coaching note: ${cleanNote}`);
    }
  } else {
    lines.push(`Bảng chấm điểm cuộc họp: ${cleanTitle}`);
    lines.push(
      `Bộ tiêu chí: ${scorecard.rubricLabel} | Điểm: ${scorecard.score}/100 (Hạng ${scorecard.grade} - ${scorecard.gradeLabel})`,
    );
    lines.push(`Tiêu chí (${scorecard.passedCount}/${scorecard.totalCriteria} đạt):`);
    for (const criterion of scorecard.criteria) {
      const tag = criterion.effectiveStatus === 'pass' ? '[Đạt]' : '[Cần bổ sung]';
      const clock = criterion.clockLabel ? ` ${criterion.clockLabel}` : '';
      lines.push(`- ${tag} ${criterion.label} (${criterion.earnedPoints}/${criterion.weight})${clock}`);
    }
    const cleanNote = scrubExecutiveShareText(input.coachingNote ?? '');
    if (cleanNote) {
      lines.push('');
      lines.push(`Ghi chú huấn luyện: ${cleanNote}`);
    }
  }

  return scrubExecutiveShareText(lines.join('\n'));
}
