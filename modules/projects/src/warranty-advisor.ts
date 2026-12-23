// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 37C Slice 3 (#11969): Read-only caller-RLS source query & deterministic engine
// for Metered @Vy (gm) Warranty Coverage, Dispatch & Out-of-Warranty Quote Advisor.
// Manager-only RBAC (assertCanManage), zero DB writes, bounded scans (target snag, up to 50
// warranties, up to 20 project members, up to 20 prior subcontractor work orders), strips all
// PII (emails, phones, tax codes, bank numbers, URLs, UUIDs, reporter/vendor names & contacts)
// from every prompt-forwarded field before LLM handoff (retaining server-only displayLabelsByTargetId
// strictly outside LLM prompts for manager approval labels), and computes deterministic VI/EN
// coverage verdicts, dispatch rankings, client reply drafts, and decimal.js out-of-warranty quote
// skeletons (100% AI-off capable).
import { sql } from 'kysely';
import {
  PROJECT_WARRANTY_ADVISOR_DISPATCH_MAX,
  PROJECT_WARRANTY_ADVISOR_MEMBERS_SCAN_MAX,
  PROJECT_WARRANTY_ADVISOR_SUBCONTRACTORS_SCAN_MAX,
  PROJECT_WARRANTY_ADVISOR_WARRANTIES_SCAN_MAX,
  zProjectWarrantyAdvisorInput,
  type ProjectSnagCoverageVerdict,
  type ProjectSnagOrigin,
  type ProjectSnagSeverity,
  type ProjectSnagStatus,
  type ProjectWarrantyAdvisorDispatchRecommendation,
  type ProjectWarrantyAdvisorFlagCode,
  type ProjectWarrantyAdvisorPriority,
  type ProjectWarrantyAdvisorQuoteLine,
  type ProjectWarrantyAdvisorVerdict,
  type ProjectWarrantyCurrency,
  type ProjectWarrantyStatus,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { DomainError, defineQuery, type QueryDef } from '@ludy/kernel-runtime';
import { toDateString } from './expenses.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import { READERS, assertCanManage, loadProject, userOf } from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

const ZERO = new Decimal(0);
const INSPECTION_HOURS_QTY = new Decimal(2);
const REMEDIATION_LOT_QTY = new Decimal(1);

const STEALTH_RE = /(?![\t\n\r])\p{Cc}|\p{Cf}|[\u{E0000}-\u{E007F}]/gu;
const EM_EN_DASH_RE = /[\u2013\u2014]/g;
const EMAIL_RE =
  /(?:mailto:\s*)?(?<![\p{L}\p{N}_.%+-])[\p{L}\p{N}_%+-]+(?:\.[\p{L}\p{N}_%+-]+)*@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?![\p{L}\p{N}-])/giu;
const OBFUSCATED_EMAIL_RE =
  /\b[a-z0-9._%+-]+\s*(?:\[\s*at\s*\]|\(\s*at\s*\))\s*[a-z0-9.-]+\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\))\s*[a-z]{2,}\b/gi;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>'")]+/gi;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TAX_CODE_CONTEXT_RE =
  /(?<![\p{L}\p{N}])(?:MST|mã\s+số\s+thuế|ma\s+so\s+thue|tax\s+code|taxCode|tax_code|TIN)\s*(?:[:#.-]\s*|\s+)\d{10}(?:-\d{3})?(?![\p{L}\p{N}-])/giu;
const TAX_CODE_BRANCH_RE = /(?<![\p{L}\p{N}-])\d{10}-\d{3}(?![\p{L}\p{N}-])/gu;
const BANK_CONTEXT_RE =
  /(?<![\p{L}\p{N}])(?:STK|số\s+tài\s+khoản|so\s+tai\s+khoan|tài\s+khoản\s+ngân\s+hàng|tai\s+khoan\s+ngan\s+hang|TKNH|bank\s+account(?:\s+(?:no\.?|number))?|account\s+(?:no\.?|number)|acct\.?|IBAN)\s*(?:[:#.-]\s*|\s+)\d(?:[ -]?\d){7,19}(?![\p{L}\p{N}-])/giu;
const VN_PHONE_RE =
  /(?<![\p{L}\p{N}.+-])(?:\(\+84\)|\+84|84|0)[ .-]?(?:(?:3|5|7|8|9)\d(?:[ .-]?\d){7}|2\d(?:[ .-]?\d){7,9})(?![\p{L}\p{N}-]|\.\d)/gu;
const INTL_PHONE_RE =
  /(?<![\p{L}\p{N}])(?:\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?\d(?:[\s.-]?\d){6,13}|\(\d{2,4}\)[\s.-]?\d{3,4}[\s.-]?\d{3,4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b)(?![\p{L}\p{N}])/gu;
const STANDALONE_LEADING_ZERO_TAX_RE = /(?<![\p{L}\p{N}.-])0\d{9}(?![\p{L}\p{N}-]|\.\d)/gu;
const PERSON_LABEL_RE =
  /(?<![\p{L}\p{N}])(?:[Nn]gười\s+[Nn]hận|[Nn]guoi\s+[Nn]han|[Nn]gười\s+[Ll]iên\s+[Hh]ệ|[Nn]guoi\s+[Ll]ien\s+[Hh]e|[Ll]iên\s+[Hh]ệ|[Ll]ien\s+[Hh]e|[Nn]gười\s+[Bb]áo|[Nn]guoi\s+[Bb]ao|[Kk]hách\s+[Hh]àng|[Kk]hach\s+[Hh]ang|[Cc]ontact|[Rr]eporter|[Rr]ecipient|[Aa]ssignee)\s*[:-]\s*[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,3}/gu;
const HONORIFIC_PERSON_RE =
  /(?<![\p{L}\p{N}])(?:Mr\.?|Mrs\.?|Ms\.?|Dr\.?|Anh|Chị|Chi(?!\s+Ph[íi](?![\p{L}]))|Ông|Ong|Bà|Ba|anh|chị|chi(?!\s+ph[íi](?![\p{L}]))|ông|ong|bà|ba)\s+[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,3}/gu;
const VN_FULL_NAME_RE =
  /(?<![\p{L}\p{N}])(?:Nguyễn|Nguyen|Trần|Tran|Lê|Le|Phạm|Pham|Hoàng|Hoang|Huỳnh|Huynh|Phan|Vũ|Vu|Võ|Vo|Đặng|Dang|Bùi|Bui|Đỗ|Do|Hồ|Ho|Ngô|Ngo|Dương|Duong|Lý|Ly)\s+[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,2}(?![\p{L}\p{N}])/gu;

const VI_DIACRITIC_RE =
  /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i;

const OUT_OF_SCOPE_EN_PATTERNS = [
  /\bout\s+of\s+scope\b/i,
  /\bmisuse\b/i,
  /\baccidental\s+damage\b/i,
  /\bwater\s+damage\b/i,
  /\bunauthorized\b/i,
  /\bthird[\s-]+party\b/i,
  /\bnormal\s+wear\b/i,
  /\balteration\b/i,
  /\bimpact\s+damage\b/i,
  /\bforce\s+majeure\b/i,
  /\bexcluded\b/i,
];

const OUT_OF_SCOPE_VI_ACCENTED_PATTERNS = [
  /(?<![\p{L}\p{N}])ngoài\s+phạm\s+vi(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])tự\s+ý(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])tự\s+sửa(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])tự\s+tháo(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])va\s+đập(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])rơi\s+vỡ(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])ngập\s+nước(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])thiên\s+tai(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])cháy\s+nổ(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])hao\s+mòn\s+tự\s+nhiên(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])bên\s+thứ\s+ba(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])lỗi\s+người\s+dùng(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])không\s+thuộc\s+bảo\s+hành(?![\p{L}\p{N}])/iu,
];

const OUT_OF_SCOPE_VI_FOLDED_PATTERNS = [
  /\bngoai\s+pham\s+vi\b/i,
  /\btu\s+y\b/i,
  /\btu\s+sua\b/i,
  /\btu\s+thao\b/i,
  /\bva\s+dap\b/i,
  /\broi\s+vo\b/i,
  /\bngap\s+nuoc\b/i,
  /\bthien\s+tai\b/i,
  /\bchay\s+no\b/i,
  /\bhao\s+mon\s+tu\s+nhien\b/i,
  /\bben\s+thu\s+ba\b/i,
  /\bloi\s+nguoi\s+dung\b/i,
  /\bkhong\s+thuoc\s+bao\s+hanh\b/i,
];

const EN_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'under', 'check',
  'project', 'snag', 'defect', 'warranty', 'not', 'are', 'was', 'were', 'has', 'have',
  'had', 'does', 'did', 'but', 'all', 'any', 'our', 'your', 'its', 'can', 'may', 'will',
  'per', 'via', 'only', 'also', 'other', 'without', 'except', 'excluding', 'include',
  'includes', 'including', 'covered', 'coverage', 'scope', 'item', 'items', 'work', 'works',
  'system', 'systems', 'month', 'months', 'year', 'years', 'day', 'days', 'room', 'rooms',
  'floor', 'floors', 'area', 'areas', 'zone', 'zones', 'building', 'office', 'lobby',
  'hallway', 'house', 'home', 'period', 'term', 'active', 'standard', 'general',
  'repair', 'repairs', 'fix', 'fixing', 'rectification', 'technical', 'service',
]);

const VI_ACCENTED_STOP_WORDS = new Set([
  'của', 'cho', 'với', 'tại', 'các', 'một', 'bảo', 'hành', 'lỗi', 'hạng', 'mục', 'dự',
  'án', 'thi', 'công', 'sửa', 'chữa', 'sau', 'khi', 'cần', 'được', 'đang', 'này',
  'không', 'chưa', 'bao', 'gồm', 'nhưng', 'những', 'người', 'ngoại', 'trừ', 'ngoài',
  'phạm', 'trên', 'dưới', 'trong', 'theo', 'tất', 'cũng', 'hoặc', 'nếu', 'phải', 'mọi',
  'toàn', 'vẫn', 'trước', 'khác', 'thuộc',
  'thống', 'tháng', 'ngày', 'năm', 'phòng', 'tầng', 'khu', 'vực', 'nhà', 'văn', 'trình',
  'thiết', 'thời', 'hạn', 'chính', 'tiêu', 'chuẩn', 'chung', 'lang', 'sảnh', 'tòa', 'toà',
  'khối', 'căn', 'lầu', 'khắc', 'phục', 'thuật',
  // 2-character Vietnamese function/stop words (keeps real 2-char nouns like đá, gỗ, tủ, bể, kệ)
  'và', 'bị', 'có', 'là', 'từ', 'về', 'đã', 'sẽ', 'để', 'vì', 'hệ', 'bộ', 'số', 'độ',
  'kỳ', 'vụ', 'tự', 'bà', 'cô', 'họ', 'lệ', 'mà', 'đó', 'ấy', 'nọ', 'lỗ', 'kỹ', 'xử', 'lý',
  'sự', 'cố',
]);

const VI_FOLDED_STOP_WORDS = new Set([
  'cua', 'cho', 'voi', 'tai', 'cac', 'mot', 'bao', 'hanh', 'loi', 'hang', 'muc', 'du',
  'an', 'thi', 'cong', 'sua', 'chua', 'sau', 'khi', 'can', 'duoc', 'dang', 'nay',
  'khong', 'chua', 'gom', 'nhung', 'nguoi', 'ngoai', 'tru', 'pham', 'tren', 'duoi',
  'trong', 'theo', 'tat', 'cung', 'hoac', 'neu', 'phai', 'moi', 'toan', 'van', 'truoc',
  'khac', 'thuoc',
  'thong', 'thang', 'ngay', 'nam', 'phong', 'tang', 'khu', 'vuc', 'nha', 'van', 'trinh',
  'thiet', 'thoi', 'han', 'chinh', 'tieu', 'chuan', 'chung', 'lang', 'sanh', 'toa',
  'khoi', 'can', 'lau', 'phuc', 'thuat',
]);

const EXCLUSION_GENERIC_WORDS = new Set([
  'hu', 'hong', 'nut', 'gay', 'damage', 'damaged', 'broken', 'fault', 'faulty',
  'failure', 'issue', 'problem', 'wear', 'tear', 'natural', 'normal', 'caused',
  'hao', 'mon', 'nhien', 'dap', 'roi', 'tru', 'dung', 'phat', 'sinh',
]);

const EXCLUSION_TRIGGER_RE =
  /(?<![\p{L}\p{N}])(?:(?:không|khong)\s+(?:bao\s+(?:gồm|gom)|áp\s+dụng|ap\s+dung|thuộc\s+(?:phạm\s+vi\s+)?(?:bảo\s+hành|bao\s+hanh)|(?:nằm|nam)\s+trong\s+(?:(?:phạm\s+vi|pham\s+vi)\s+)?(?:bảo\s+hành|bao\s+hanh)|(?:được|duoc)\s+(?:bảo\s+hành|bao\s+hanh)|bảo\s+hành|bao\s+hanh)|(?:(?:nằm|nam)\s+)?(?:ngoài|ngoai)\s+(?:phạm\s+vi|pham\s+vi)(?:\s+(?:bảo\s+hành|bao\s+hanh))?|(?:ngoại\s+trừ|ngoai\s+tru|loại\s+trừ|loai\s+tru|trừ\s+các|tru\s+cac)|(?<!(?:khấu|khau|giảm|giam|phòng|phong|diệt|diet|khử|khu|loại|loai)\s+)(?:trừ|tru)|(?:out\s+of|outside)\s+(?:(?:the\s+|active\s+)?warranty\s+)?(?:scope|coverage)|(?:(?:does|do|is|are|will|shall)\s+not|(?:does|do|is|are|wo)n['’]t)\s+(?:be\s+)?(?:cover(?:ed)?|includ(?:e|ed|ing)|apply(?:\s+to)?)|(?:exclusions?|exclud(?:ing|ed|es)|not\s+(?:includ(?:ed|ing)|covered)|except(?:\s+for)?))(?![\p{L}\p{N}])/iu;

const PREDICATE_EXCLUSION_RE =
  /^(?:(?:không|khong)\s+(?:áp\s+dụng|ap\s+dung|thuộc\s+(?:phạm\s+vi\s+)?(?:bảo\s+hành|bao\s+hanh)|(?:nằm|nam)\s+trong\s+(?:(?:phạm\s+vi|pham\s+vi)\s+)?(?:bảo\s+hành|bao\s+hanh)|(?:được|duoc)\s+(?:bảo\s+hành|bao\s+hanh)|bảo\s+hành|bao\s+hanh)|(?:(?:nằm|nam)\s+)?(?:ngoài|ngoai)\s+(?:phạm\s+vi|pham\s+vi)(?:\s+(?:bảo\s+hành|bao\s+hanh))?|(?:(?:bị|bi|được|duoc)\s+)?(?:loại\s+trừ|loai\s+tru)|(?:out\s+of|outside)\s+(?:(?:the\s+|active\s+)?warranty\s+)?(?:scope|coverage)|(?:(?:is|are|will|shall)\s+not|(?:is|are|wo)n['’]t)\s+(?:be\s+)?(?:covered|included|excluded)|(?:(?:does|do)\s+not|(?:does|do)n['’]t)\s+apply|not\s+(?:covered|included)|excluded)$/iu;
const POSITIVE_COVERAGE_VERB_RE =
  /(?<![\p{L}\p{N}])(?:bảo\s+hành|bao\s+hanh|covered|includes?|phạm\s+vi|pham\s+vi|scope)(?![\p{L}\p{N}])/iu;
const SUBJECT_CLAUSE_DELIM_RE =
  /(?:,|(?<![\p{L}\p{N}])(?:nhưng|nhung|tuy\s+nhiên|tuy\s+nhien|còn|con|riêng|rieng|but|however|whereas|while)(?![\p{L}\p{N}]))/iu;
const PREDICATE_NO_OBJECT_AFTER_RE =
  /^\s*(?:[.;!?,)\]]|$|(?:nhưng|nhung|tuy\s+nhiên|tuy\s+nhien|còn|con|riêng|rieng|but|however|whereas|while)(?![\p{L}\p{N}])|(?:from|under|by|in|within|per|theo|trong|tại|tai|với|voi|khỏi|khoi)(?![\p{L}\p{N}])|(?:bảo\s+hành|bao\s+hanh|warranty)(?=\s*(?:[.;!?,)\]]|$|nhưng|nhung|tuy\s+nhiên|tuy\s+nhien|còn|con|riêng|rieng|but|however|whereas|while|theo|trong|tại|tai|với|voi|under|by|in|from)))/iu;
const PREDICATE_END_DELIM_RE =
  /(?:(?<!\d)\.(?=\s|$)|[;!?,)\]]|(?<![\p{L}\p{N}])(?:nhưng|nhung|tuy\s+nhiên|tuy\s+nhien|còn|con|riêng|rieng|but|however|whereas|while)(?![\p{L}\p{N}]))/iu;

const UNORDERED_BULLET_RE = /^[-*•+]\s+/;
const ORDERED_BULLET_RE = /^\d+[.)]\s+/;
const MARKDOWN_HEADING_RE = /^#{1,6}\s+/;
const INLINE_SENTENCE_END_RE = /(?<!\d)\.(?=\s|$)|!/;

function splitPrecedingClause(before: string): { prefix: string; clause: string } {
  let splitIdx = -1;
  for (let i = before.length - 1; i >= 0; i -= 1) {
    const ch = before[i];
    if (ch === ';' || ch === '!' || ch === '?') {
      splitIdx = i;
      break;
    }
    if (ch === '.') {
      const prev = i > 0 ? before.charAt(i - 1) : '';
      const next = i + 1 < before.length ? before.charAt(i + 1) : '';
      if (!(/\d/.test(prev) && /\d/.test(next)) && !/\d/.test(prev)) {
        splitIdx = i;
        break;
      }
    }
  }
  if (splitIdx < 0) {
    return { prefix: '', clause: before };
  }
  return {
    prefix: before.slice(0, splitIdx + 1),
    clause: before.slice(splitIdx + 1),
  };
}

const CONJUNCTION_CONTINUATION_RE =
  /^(?:,|(?<![\p{L}\p{N}])(?:và|va|hoặc|hoac|cùng|cung|hay|and|or)(?![\p{L}\p{N}]))/iu;
const EXCLUDED_ITEM_SPLIT_RE =
  /(?:[,;\r\n]+|(?<![\p{L}\p{N}])(?:và|va|hoặc|hoac|cùng|cung|hay|and|or)(?![\p{L}\p{N}]))/iu;

// Linear O(N) line-by-line parser separating positive scope text from excluded scope clauses/blocks.
// Handles semicolon lists, inline numbered lists (1. ... 2. ...), unbulleted blocks after headings
// ending in ":", lead-in headings with words before ":", loose markdown lists separated by blank
// lines, numbered headings followed by unindented unordered bullets, nested bullet lists,
// hard-wrapped exclusions (including conjunction continuations), and subject-first predicate
// exclusions ("Bóng đèn không bảo hành", "Light bulbs are not covered.") without regex ReDoS.
export function splitWarrantyScopeClauses(rawScope: string): {
  positiveScope: string;
  excludedScope: string;
} {
  const positiveParts: string[] = [];
  const excludedParts: string[] = [];
  const lines = rawScope.normalize('NFC').split(/\r?\n/);

  let mode: 'none' | 'heading_bullets' | 'heading_lines' | 'bullet_children' | 'pending_conjunction' =
    'none';
  let seenBlockContent = false;
  let parentIndent = 0;
  let allowSameIndentUnordered = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    const bulletKind: 'unordered' | 'ordered' | null = UNORDERED_BULLET_RE.test(trimmed)
      ? 'unordered'
      : ORDERED_BULLET_RE.test(trimmed)
        ? 'ordered'
        : null;
    const isBullet = bulletKind !== null;
    const isHeadingLine =
      MARKDOWN_HEADING_RE.test(trimmed) ||
      (!isBullet && /:\s*[*_`]*$/.test(trimmed) && !EXCLUSION_TRIGGER_RE.test(trimmed));

    if (mode !== 'none') {
      if (trimmed === '') {
        // In bullet modes, keep the block pending across blank lines so loose Markdown lists
        // ("Không bao gồm:\n- Bóng đèn\n\n- Công tắc") stay grouped until a non-qualifying line.
        if (mode === 'heading_bullets' || mode === 'bullet_children') {
          continue;
        }
        mode = 'none';
        seenBlockContent = false;
        allowSameIndentUnordered = false;
        continue;
      }
      if (mode === 'pending_conjunction') {
        if (!isBullet && !isHeadingLine && CONJUNCTION_CONTINUATION_RE.test(trimmed)) {
          const endMatch = INLINE_SENTENCE_END_RE.exec(trimmed);
          if (!endMatch) {
            excludedParts.push(trimmed);
            mode = /,\s*$/.test(trimmed) ? 'heading_lines' : 'pending_conjunction';
            seenBlockContent = true;
            continue;
          }
          const endPos = endMatch.index + endMatch[0].length;
          excludedParts.push(trimmed.slice(0, endPos));
          const rest = trimmed.slice(endPos).trim();
          if (rest) positiveParts.push(rest);
          mode = 'none';
          seenBlockContent = false;
          continue;
        }
        mode = 'none';
        seenBlockContent = false;
      } else if (mode === 'bullet_children') {
        const qualifiesAsChild =
          isBullet &&
          (indent > parentIndent ||
            (allowSameIndentUnordered && bulletKind === 'unordered' && indent === parentIndent));
        if (qualifiesAsChild) {
          excludedParts.push(trimmed);
          continue;
        }
        mode = 'none';
        allowSameIndentUnordered = false;
      } else if (mode === 'heading_bullets') {
        if (isBullet) {
          seenBlockContent = true;
          excludedParts.push(trimmed);
          continue;
        }
        if (!seenBlockContent && !isHeadingLine && !EXCLUSION_TRIGGER_RE.test(trimmed)) {
          mode = 'heading_lines';
          seenBlockContent = true;
          excludedParts.push(trimmed);
          continue;
        }
        mode = 'none';
        seenBlockContent = false;
      } else if (mode === 'heading_lines') {
        if (!isHeadingLine && !EXCLUSION_TRIGGER_RE.test(trimmed)) {
          excludedParts.push(trimmed);
          continue;
        }
        mode = 'none';
        seenBlockContent = false;
      }
    }

    if (trimmed === '') continue;

    const firstMatch = EXCLUSION_TRIGGER_RE.exec(line);
    if (!firstMatch) {
      positiveParts.push(line);
      continue;
    }

    const before = line.slice(0, firstMatch.index);
    const after = line.slice(firstMatch.index + firstMatch[0].length);
    const cleanBefore = before
      .replace(/^\s*(?:[-*•+]|\d+[.)])\s+/, '')
      .replace(/^[#*\s_-]+|[#*\s_-]+$/g, '');
    const afterStripped = after.replace(/[*_`:\s.!?]+/g, '');
    const isColonLeadIn = /:\s*[*_`]*$/.test(after.trim());
    const isBareHeading = cleanBefore === '' && afterStripped === '';
    const isHardWrappedObjectTrigger =
      !PREDICATE_EXCLUSION_RE.test(firstMatch[0]) && afterStripped === '';

    // Enter block mode when the line ends in ":", is a bare heading, or ends right after an
    // object-taking exclusion trigger ("Hệ thống điện, không bao gồm\nbóng đèn và công tắc."),
    // never for subject-first predicate sentences like "Bóng đèn không bảo hành".
    if (isColonLeadIn || isBareHeading || isHardWrappedObjectTrigger) {
      if (cleanBefore) positiveParts.push(cleanBefore);
      excludedParts.push(`${firstMatch[0]}${after}`);
      if (isBullet) {
        mode = 'bullet_children';
        parentIndent = indent;
        allowSameIndentUnordered = bulletKind === 'ordered';
      } else {
        mode = 'heading_bullets';
        seenBlockContent = false;
        allowSameIndentUnordered = false;
      }
      continue;
    }

    // Inline exclusion clause(s) on this line: handles both object-following triggers
    // ("Phạm vi: dây điện, trừ bóng đèn.") and subject-first predicate triggers
    // ("Bóng đèn không bảo hành.", "Light bulbs are not covered. Electrical wiring is covered.").
    let segment = line;
    let endsWithContinuationComma = false;
    let endsWithUnterminatedExclusion = false;
    while (segment.trim()) {
      const triggerMatch = EXCLUSION_TRIGGER_RE.exec(segment);
      if (!triggerMatch) {
        positiveParts.push(segment);
        endsWithContinuationComma = false;
        endsWithUnterminatedExclusion = false;
        break;
      }
      const segBefore = segment.slice(0, triggerMatch.index);
      const triggerText = triggerMatch[0];
      const segAfter = segment.slice(triggerMatch.index + triggerText.length);
      const isPredicateTrigger = PREDICATE_EXCLUSION_RE.test(triggerText);

      const { prefix, clause } = splitPrecedingClause(segBefore);
      const cleanedClause = clause
        .replace(/^\s*(?:[-*•+]|\d+[.)])\s+/, '')
        .replace(/^[#*\s_([-]+|[#*\s_([-]+$/g, '');
      const hasNoObjectAfter = isPredicateTrigger && PREDICATE_NO_OBJECT_AFTER_RE.test(segAfter);
      const isSubjectFirstExclusion = hasNoObjectAfter && cleanedClause.length > 0;

      let excludedLead = triggerText;
      if (isSubjectFirstExclusion) {
        const posVerbMatch = POSITIVE_COVERAGE_VERB_RE.exec(clause);
        if (!posVerbMatch) {
          if (prefix.trim()) positiveParts.push(prefix);
          excludedLead = `${clause}${triggerText}`;
        } else {
          // A prior positive clause ("Hệ thống dây điện được bảo hành, bóng đèn không bảo hành.")
          // splits after the positive verb at the next comma or contrastive conjunction so the
          // covered trade stays positive while the excluded subject moves to excludedScope.
          const afterPosVerbIdx = posVerbMatch.index + posVerbMatch[0].length;
          const tailAfterPosVerb = clause.slice(afterPosVerbIdx);
          const delimMatch = SUBJECT_CLAUSE_DELIM_RE.exec(tailAfterPosVerb);
          if (delimMatch) {
            const splitAt = afterPosVerbIdx + delimMatch.index + delimMatch[0].length;
            const coveredHead = `${prefix}${clause.slice(0, splitAt)}`;
            const excludedSubject = clause.slice(splitAt);
            if (coveredHead.trim()) positiveParts.push(coveredHead);
            excludedLead = `${excludedSubject}${triggerText}`;
          } else {
            // Ambiguous subject-first predicate without a clear delimiter: fail closed by placing
            // the clause in excludedScope rather than counting it as positive warranty evidence.
            if (prefix.trim()) positiveParts.push(prefix);
            excludedLead = `${clause}${triggerText}`;
          }
        }
      } else if (segBefore.trim()) {
        positiveParts.push(segBefore);
      }

      if (isSubjectFirstExclusion) {
        const predEndMatch = PREDICATE_END_DELIM_RE.exec(segAfter);
        if (!predEndMatch) {
          const excludedChunk = `${excludedLead}${segAfter}`;
          excludedParts.push(excludedChunk);
          endsWithContinuationComma = false;
          endsWithUnterminatedExclusion = true;
          break;
        }
        const includeDelim = /^[.;!?,)\]]$/.test(predEndMatch[0]);
        const endPos = predEndMatch.index + (includeDelim ? predEndMatch[0].length : 0);
        excludedParts.push(`${excludedLead}${segAfter.slice(0, endPos)}`);
        segment = segAfter.slice(endPos);
        continue;
      }

      const endMatch = INLINE_SENTENCE_END_RE.exec(segAfter);
      if (!endMatch) {
        const excludedChunk = `${excludedLead}${segAfter}`;
        excludedParts.push(excludedChunk);
        endsWithContinuationComma = /,\s*$/.test(excludedChunk);
        endsWithUnterminatedExclusion = !endsWithContinuationComma;
        break;
      }
      const endPos = endMatch.index + endMatch[0].length;
      excludedParts.push(`${excludedLead}${segAfter.slice(0, endPos)}`);
      segment = segAfter.slice(endPos);
    }

    if (isBullet) {
      mode = 'bullet_children';
      parentIndent = indent;
      allowSameIndentUnordered = false;
    } else if (endsWithContinuationComma) {
      mode = 'heading_lines';
      seenBlockContent = true;
      allowSameIndentUnordered = false;
    } else if (endsWithUnterminatedExclusion) {
      mode = 'pending_conjunction';
      seenBlockContent = true;
      allowSameIndentUnordered = false;
    }
  }

  return {
    positiveScope: positiveParts.join('\n'),
    excludedScope: excludedParts.join('\n'),
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function foldAscii(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, (m) => (m === 'đ' ? 'd' : 'D'))
    .toLowerCase();
}

interface KeywordTokenSet {
  hasDiacritics: boolean;
  exact: Set<string>;
  folded: Set<string>;
}

const EMPTY_KEYWORD_TOKENS: KeywordTokenSet = {
  hasDiacritics: false,
  exact: new Set<string>(),
  folded: new Set<string>(),
};

const PURE_NUMERIC_TOKEN_RE = /^\d+$/;

function tokenizeKeywords(raw: string): KeywordTokenSet {
  const nfc = raw.normalize('NFC');
  if (VI_DIACRITIC_RE.test(nfc)) {
    // Filter stop words BEFORE removing accents so meaningful words like "cửa" (door) or
    // "thang" (elevator/stairs) are not conflated with stop words like "của" (of) or "tháng" (month).
    // Keep 2-character accented Vietnamese nouns ("đá", "gỗ", "tủ", "bể", "kệ") while excluding
    // 2-character Vietnamese function words, purely numeric tokens (years/dates), and generic
    // damage words ("hỏng", "nứt", "broken", "damage") so they never count as trade evidence.
    const rawTokens = nfc
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((t) => t.length >= 3 || (t.length === 2 && VI_DIACRITIC_RE.test(t)));
    const exact = new Set<string>();
    const folded = new Set<string>();
    for (const tok of rawTokens) {
      if (PURE_NUMERIC_TOKEN_RE.test(tok)) continue;
      if (EN_STOP_WORDS.has(tok) || VI_ACCENTED_STOP_WORDS.has(tok)) continue;
      const asc = foldAscii(tok);
      if (
        asc.length >= 2 &&
        !PURE_NUMERIC_TOKEN_RE.test(asc) &&
        !EN_STOP_WORDS.has(asc) &&
        !EXCLUSION_GENERIC_WORDS.has(asc)
      ) {
        exact.add(tok);
        folded.add(asc);
      }
    }
    return { hasDiacritics: true, exact, folded };
  }
  const asc = foldAscii(nfc);
  const tokens = asc
    .split(/[^a-z0-9]+/)
    .filter(
      (t) =>
        t.length >= 3 &&
        !PURE_NUMERIC_TOKEN_RE.test(t) &&
        !EN_STOP_WORDS.has(t) &&
        !VI_FOLDED_STOP_WORDS.has(t) &&
        !EXCLUSION_GENERIC_WORDS.has(t),
    );
  const set = new Set(tokens);
  return { hasDiacritics: false, exact: set, folded: set };
}

function tokenOverlapScore(a: KeywordTokenSet, b: KeywordTokenSet): number {
  // Compare accented tokens directly when both sides contain Vietnamese diacritics so distinct
  // words like "thang" vs "tháng" or "mối" vs "mới" never collide via ASCII folding.
  const left = a.hasDiacritics && b.hasDiacritics ? a.exact : a.folded;
  const right = a.hasDiacritics && b.hasDiacritics ? b.exact : b.folded;
  let hits = 0;
  for (const token of left) {
    if (right.has(token)) hits += 1;
  }
  return hits;
}

export function stripWarrantyAdvisorPii(
  raw: string | null | undefined,
  maxLen: number,
  extraRedactTokens?: readonly string[],
): string {
  if (!raw) return '';
  let text = raw
    .replace(STEALTH_RE, ' ')
    .replace(EM_EN_DASH_RE, '-')
    .replace(EMAIL_RE, ' ')
    .replace(OBFUSCATED_EMAIL_RE, ' ')
    .replace(URL_RE, ' ')
    .replace(UUID_RE, ' ')
    .replace(TAX_CODE_CONTEXT_RE, ' ')
    .replace(TAX_CODE_BRANCH_RE, ' ')
    .replace(BANK_CONTEXT_RE, ' ')
    .replace(VN_PHONE_RE, ' ')
    .replace(INTL_PHONE_RE, ' ')
    .replace(STANDALONE_LEADING_ZERO_TAX_RE, ' ')
    .replace(PERSON_LABEL_RE, ' ')
    .replace(HONORIFIC_PERSON_RE, ' ')
    .replace(VN_FULL_NAME_RE, ' ');

  if (extraRedactTokens && extraRedactTokens.length > 0) {
    for (const token of extraRedactTokens) {
      const trimmed = token.trim();
      if (trimmed.length < 3) continue;
      // Single-word tokens (e.g. a Vietnamese given name like "Sơn" or "Lan") are matched
      // case-sensitively on Unicode word boundaries so ordinary lowercase words ("sơn", "lan can") stay intact.
      const isSingleWord = !/[\s@./:]/.test(trimmed);
      const flags = isSingleWord ? 'gu' : 'giu';
      text = text.replace(
        new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(trimmed)}(?![\\p{L}\\p{N}])`, flags),
        ' ',
      );
    }
  }

  return text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function formatDecimal4(value: InstanceType<typeof Decimal>): string {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

function resolveCurrency(projectCurrency: string | null | undefined): ProjectWarrantyCurrency {
  if (projectCurrency === 'VND' || projectCurrency === 'USD' || projectCurrency === 'EUR') {
    return projectCurrency;
  }
  return 'VND';
}

function toVnLocalDate(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return toDateString(value);
  const vnMs = date.getTime() + 7 * 60 * 60 * 1000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

export interface ProjectWarrantyAdvisorSnagSnapshot {
  id: string;
  code: string;
  title: string;
  description: string | null;
  location: string | null;
  severity: ProjectSnagSeverity;
  status: ProjectSnagStatus;
  origin: ProjectSnagOrigin;
  tainted: boolean;
  currentCoverageVerdict: ProjectSnagCoverageVerdict;
  linkedWarrantyId: string | null;
  assigneeUserId: string | null;
  linkedWorkOrderId: string | null;
  dueOn: string | null;
  reportedOn: string;
  slaBreached: boolean;
  resolutionNote: string | null;
}

export interface ProjectWarrantyAdvisorWarrantySnapshot {
  id: string;
  code: string;
  title: string;
  scopeSummary: string | null;
  warrantyStartOn: string;
  warrantyEndOn: string;
  slaResponseHours: number;
  slaResolutionHours: number | null;
  status: ProjectWarrantyStatus;
  inDateWindow: boolean;
  expiredAsOfToday: boolean;
}

export interface ProjectWarrantyAdvisorCandidate {
  kind: 'member' | 'subcontractor';
  targetId: string;
  label: string;
  roleHint: string;
  keywordMatchScore: number;
}

export interface ProjectWarrantyAdvisorSource {
  projectId: string;
  projectName: string;
  asOfDate: string;
  locale: 'vi' | 'en';
  currency: ProjectWarrantyCurrency;
  hourlyRate: string | null;
  snag: ProjectWarrantyAdvisorSnagSnapshot;
  warranties: ProjectWarrantyAdvisorWarrantySnapshot[];
  candidates: ProjectWarrantyAdvisorCandidate[];
  // Server-only human display labels and raw vendor names keyed by candidate targetId (member
  // display_name/email or subcontractor vendor_name). Never forwarded into LLM prompts; applied
  // after verification so managers see real names and prefill exact vendor names safely.
  displayLabelsByTargetId: Record<string, string>;
  vendorNamesByTargetId: Record<string, string>;
  verifiedFlagCodes: ProjectWarrantyAdvisorFlagCode[];
  deterministicCoverageVerdict: ProjectWarrantyAdvisorVerdict;
  deterministicMatchedWarrantyId: string | null;
  deterministicMatchedWarrantyCode: string | null;
  deterministicCoverageRationale: string;
  deterministicDispatchRecommendations: ProjectWarrantyAdvisorDispatchRecommendation[];
  deterministicClientReplyDraft: string;
  deterministicOutOfWarrantyQuoteLines: ProjectWarrantyAdvisorQuoteLine[];
  deterministicHighlights: string[];
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface RawSnagAdvisorRow {
  id: string;
  code: string;
  title: string;
  description: string | null;
  location: string | null;
  severity: ProjectSnagSeverity;
  status: ProjectSnagStatus;
  origin: ProjectSnagOrigin;
  tainted: boolean;
  coverage_verdict: ProjectSnagCoverageVerdict;
  warranty_id: string | null;
  reporter_name: string | null;
  reporter_contact: string | null;
  assignee_user_id: string | null;
  linked_work_order_id: string | null;
  due_on: Date | string | null;
  sla_due_at: Date | string | null;
  resolution_note: string | null;
  created_at: Date | string;
}

interface RawWarrantyAdvisorRow {
  id: string;
  code: string;
  title: string;
  scope_md: string | null;
  warranty_start_on: Date | string;
  warranty_end_on: Date | string;
  sla_response_hours: number;
  sla_resolution_hours: number | null;
  retention_currency: ProjectWarrantyCurrency;
  status: ProjectWarrantyStatus;
}

interface RawMemberRow {
  user_id: string;
}

interface RawWorkOrderCandidateRow {
  id: string;
  vendor_name: string;
  vendor_contact: string | null;
  vendor_tax_code: string | null;
  title: string;
  scope_md: string | null;
  status: string;
}

function fieldHasOutOfScopeSignal(rawField: string | null | undefined): boolean {
  if (!rawField) return false;
  const nfc = rawField.normalize('NFC');
  if (OUT_OF_SCOPE_EN_PATTERNS.some((re) => re.test(nfc))) return true;
  if (VI_DIACRITIC_RE.test(nfc)) {
    return OUT_OF_SCOPE_VI_ACCENTED_PATTERNS.some((re) => re.test(nfc));
  }
  const folded = foldAscii(nfc);
  return OUT_OF_SCOPE_VI_FOLDED_PATTERNS.some((re) => re.test(folded));
}

function hasOutOfScopeSignal(rawFields: readonly (string | null | undefined)[]): boolean {
  return rawFields.some((field) => fieldHasOutOfScopeSignal(field));
}

function buildDeterministicRationale(args: {
  locale: 'vi' | 'en';
  snagCode: string;
  reportedOn: string;
  verdict: ProjectWarrantyAdvisorVerdict;
  matchedWarranty: ProjectWarrantyAdvisorWarrantySnapshot | null;
  rematchedFromVoidedOrClosed?: boolean;
  voidedOrClosedWithUnmatchedActive?: boolean;
  rematchedFromExpired?: ProjectWarrantyAdvisorWarrantySnapshot | null;
  rematchedFromExpiredReason?: 'renewal' | 'other_active' | 'general' | null;
  rematchedFromPortalAutoLink?: boolean;
  closedWithinReportWindow?: boolean;
  anyClosedCoveredReportDate?: boolean;
  inferredMatchLacksScopeEvidence?: boolean;
  flags: readonly ProjectWarrantyAdvisorFlagCode[];
}): string {
  const {
    locale,
    snagCode,
    reportedOn,
    verdict,
    matchedWarranty,
    rematchedFromVoidedOrClosed,
    voidedOrClosedWithUnmatchedActive,
    rematchedFromExpired,
    rematchedFromExpiredReason,
    rematchedFromPortalAutoLink,
    closedWithinReportWindow,
    anyClosedCoveredReportDate,
    inferredMatchLacksScopeEvidence,
    flags,
  } = args;
  const hasOutOfScope = flags.includes('OUT_OF_SCOPE_SIGNAL');
  const hasSlaBreach = flags.includes('SLA_BREACHED');

  if (locale === 'en') {
    if (verdict === 'in_warranty' && matchedWarranty) {
      const slaNote = hasSlaBreach ? ' Response SLA is currently overdue.' : '';
      return `Defect ${snagCode} (reported ${reportedOn}) falls within warranty ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} to ${matchedWarranty.warrantyEndOn}) with no out-of-scope damage signal.${slaNote}`;
    }
    if (verdict === 'out_of_warranty') {
      if (matchedWarranty && matchedWarranty.expiredAsOfToday) {
        return `Defect ${snagCode} (reported ${reportedOn}) falls after warranty ${matchedWarranty.code} ended on ${matchedWarranty.warrantyEndOn}. Paid remediation requires written client approval.`;
      }
      if (matchedWarranty && (matchedWarranty.status === 'voided' || matchedWarranty.status === 'closed')) {
        return `Defect ${snagCode} references warranty ${matchedWarranty.code} with status ${matchedWarranty.status}; no active coverage applies.`;
      }
      return `Project has no warranty covering defect ${snagCode} as of report date ${reportedOn}. Paid remediation requires a client-approved quote or change order.`;
    }
    if (matchedWarranty && closedWithinReportWindow) {
      return `Defect ${snagCode} was reported on ${reportedOn} within warranty ${matchedWarranty.code} term (${matchedWarranty.warrantyStartOn} to ${matchedWarranty.warrantyEndOn}), which has since been closed; manager review is required before confirming coverage or paid work.`;
    }
    if (anyClosedCoveredReportDate && !matchedWarranty?.inDateWindow) {
      return `Defect ${snagCode} was reported on ${reportedOn} while another project warranty (now closed) covered that date; manager review is required before confirming coverage or paid work.`;
    }
    if (matchedWarranty && rematchedFromExpired) {
      if (rematchedFromExpiredReason === 'renewal') {
        return `Defect ${snagCode} (reported ${reportedOn}) is linked to expired warranty ${rematchedFromExpired.code} (ended ${rematchedFromExpired.warrantyEndOn}), but active renewal warranty ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} to ${matchedWarranty.warrantyEndOn}) matches its trade scope; inspect on site and confirm relinking.`;
      }
      if (rematchedFromExpiredReason === 'other_active') {
        return `Defect ${snagCode} (reported ${reportedOn}) is linked to expired warranty ${rematchedFromExpired.code} (ended ${rematchedFromExpired.warrantyEndOn}), while another active project warranty ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} to ${matchedWarranty.warrantyEndOn}) matches this defect; inspect on site and confirm relinking.`;
      }
      return `Defect ${snagCode} (reported ${reportedOn}) is linked to expired warranty ${rematchedFromExpired.code} (ended ${rematchedFromExpired.warrantyEndOn}), but active project warranty ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} to ${matchedWarranty.warrantyEndOn}) covers the report date with a general scope; inspect on site and confirm relinking.`;
    }
    if (matchedWarranty && rematchedFromVoidedOrClosed) {
      return `Defect ${snagCode} (reported ${reportedOn}) was linked to a voided or closed warranty, but active warranty ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} to ${matchedWarranty.warrantyEndOn}) covers the report date; verify scope on site and confirm relinking.`;
    }
    if (matchedWarranty && voidedOrClosedWithUnmatchedActive) {
      return `Defect ${snagCode} (reported ${reportedOn}) references ${matchedWarranty.status} warranty ${matchedWarranty.code}, while another active project warranty exists without clear scope overlap; inspect on site before confirming coverage or paid work.`;
    }
    if (matchedWarranty && rematchedFromPortalAutoLink) {
      return `Portal defect ${snagCode} (reported ${reportedOn}) was auto-linked to an unrelated warranty, while active warranty ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} to ${matchedWarranty.warrantyEndOn}) matches its trade scope; inspect on site and confirm relinking.`;
    }
    if (matchedWarranty && hasOutOfScope) {
      return `Defect ${snagCode} (reported ${reportedOn}) is within warranty ${matchedWarranty.code} window (${matchedWarranty.warrantyStartOn} to ${matchedWarranty.warrantyEndOn}), but contains potential out-of-scope damage signals requiring on-site inspection before confirming coverage.`;
    }
    if (matchedWarranty && inferredMatchLacksScopeEvidence) {
      return `Active warranty ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} to ${matchedWarranty.warrantyEndOn}) covers report date ${reportedOn}, but defect ${snagCode} has no clear scope overlap with that warranty; verify coverage on site before confirming.`;
    }
    return `Defect ${snagCode} requires on-site technical inspection to confirm warranty eligibility against project scope before dispatching paid work.`;
  }

  if (verdict === 'in_warranty' && matchedWarranty) {
    const slaNote = hasSlaBreach ? ' Hiện đã quá hạn SLA phản hồi và cần ưu tiên xử lý.' : '';
    return `Lỗi ${snagCode} (ghi nhận ngày ${reportedOn}) nằm trong thời hạn phiếu bảo hành ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} đến ${matchedWarranty.warrantyEndOn}) và chưa ghi nhận dấu hiệu hư hỏng ngoài phạm vi.${slaNote}`;
  }
  if (verdict === 'out_of_warranty') {
    if (matchedWarranty && matchedWarranty.expiredAsOfToday) {
      return `Lỗi ${snagCode} (ghi nhận ngày ${reportedOn}) phát sinh sau ngày hết hạn ${matchedWarranty.warrantyEndOn} của phiếu bảo hành ${matchedWarranty.code}. Hạng mục khắc phục có phí cần khách hàng xác nhận trước khi thực hiện.`;
    }
    if (matchedWarranty && (matchedWarranty.status === 'voided' || matchedWarranty.status === 'closed')) {
      return `Phiếu bảo hành ${matchedWarranty.code} gắn với lỗi ${snagCode} hiện ở trạng thái đã đóng hoặc hủy, không còn hiệu lực bảo hành miễn phí.`;
    }
    return `Dự án chưa có phiếu bảo hành còn hiệu lực cho lỗi ${snagCode} tại ngày ghi nhận ${reportedOn}. Cần lập báo giá phát sinh để khách hàng phê duyệt trước khi thi công.`;
  }
  if (matchedWarranty && closedWithinReportWindow) {
    return `Lỗi ${snagCode} được ghi nhận ngày ${reportedOn} trong thời hạn phiếu bảo hành ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} đến ${matchedWarranty.warrantyEndOn}), nhưng phiếu này hiện đã đóng; cần quản lý kiểm tra trước khi xác nhận bảo hành hay báo giá phát sinh.`;
  }
  if (anyClosedCoveredReportDate && !matchedWarranty?.inDateWindow) {
    return `Lỗi ${snagCode} được ghi nhận ngày ${reportedOn} trong thời gian một phiếu bảo hành khác của dự án còn hiệu lực (hiện đã đóng); cần quản lý kiểm tra trước khi xác nhận bảo hành hay báo giá phát sinh.`;
  }
  if (matchedWarranty && rematchedFromExpired) {
    if (rematchedFromExpiredReason === 'renewal') {
      return `Lỗi ${snagCode} (ghi nhận ngày ${reportedOn}) đang gắn phiếu đã hết hạn ${rematchedFromExpired.code} (${rematchedFromExpired.warrantyEndOn}), nhưng phiếu gia hạn ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} đến ${matchedWarranty.warrantyEndOn}) còn hiệu lực và khớp hạng mục; cần kiểm tra phạm vi và xác nhận liên kết lại.`;
    }
    if (rematchedFromExpiredReason === 'other_active') {
      return `Lỗi ${snagCode} (ghi nhận ngày ${reportedOn}) đang gắn phiếu đã hết hạn ${rematchedFromExpired.code} (${rematchedFromExpired.warrantyEndOn}), trong khi phiếu bảo hành còn hiệu lực ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} đến ${matchedWarranty.warrantyEndOn}) khớp hạng mục lỗi này; cần kiểm tra thực tế và xác nhận liên kết lại.`;
    }
    return `Lỗi ${snagCode} (ghi nhận ngày ${reportedOn}) đang gắn phiếu đã hết hạn ${rematchedFromExpired.code} (${rematchedFromExpired.warrantyEndOn}), nhưng phiếu bảo hành chung ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} đến ${matchedWarranty.warrantyEndOn}) còn hiệu lực tại ngày ghi nhận; cần kiểm tra phạm vi và xác nhận liên kết lại.`;
  }
  if (matchedWarranty && rematchedFromVoidedOrClosed) {
    return `Phiếu bảo hành cũ gắn với lỗi ${snagCode} (ghi nhận ngày ${reportedOn}) đã đóng hoặc hủy, nhưng phiếu thay thế ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} đến ${matchedWarranty.warrantyEndOn}) còn hiệu lực tại ngày ghi nhận; cần kiểm tra phạm vi và xác nhận liên kết lại.`;
  }
  if (matchedWarranty && voidedOrClosedWithUnmatchedActive) {
    return `Lỗi ${snagCode} (ghi nhận ngày ${reportedOn}) đang gắn phiếu ${matchedWarranty.code} đã đóng hoặc hủy, trong khi dự án vẫn còn phiếu bảo hành khác đang hiệu lực nhưng chưa khớp rõ hạng mục; cần kiểm tra thực tế trước khi kết luận.`;
  }
  if (matchedWarranty && rematchedFromPortalAutoLink) {
    return `Phản hồi từ cổng khách hàng ${snagCode} (ghi nhận ngày ${reportedOn}) đang gắn tự động vào phiếu khác, trong khi phiếu ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} đến ${matchedWarranty.warrantyEndOn}) khớp hạng mục hơn; cần kiểm tra thực tế và xác nhận liên kết lại.`;
  }
  if (matchedWarranty && hasOutOfScope) {
    return `Lỗi ${snagCode} (ghi nhận ngày ${reportedOn}) nằm trong thời hạn phiếu ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} đến ${matchedWarranty.warrantyEndOn}) nhưng có dấu hiệu hư hỏng ngoài phạm vi bảo hành; cần kiểm tra thực tế trước khi kết luận.`;
  }
  if (matchedWarranty && inferredMatchLacksScopeEvidence) {
    return `Phiếu bảo hành ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} đến ${matchedWarranty.warrantyEndOn}) còn hiệu lực tại ngày ghi nhận ${reportedOn}, nhưng mô tả lỗi ${snagCode} chưa khớp rõ phạm vi phiếu này; cần kiểm tra thực tế trước khi xác nhận bảo hành.`;
  }
  return `Lỗi ${snagCode} cần kỹ thuật kiểm tra thực tế và đối chiếu phạm vi nghiệm thu trước khi xác nhận bảo hành hay báo giá phát sinh.`;
}

function buildDeterministicClientReply(args: {
  locale: 'vi' | 'en';
  snagCode: string;
  verdict: ProjectWarrantyAdvisorVerdict;
  matchedWarranty: ProjectWarrantyAdvisorWarrantySnapshot | null;
}): string {
  const { locale, snagCode, verdict, matchedWarranty } = args;
  if (locale === 'en') {
    if (verdict === 'in_warranty' && matchedWarranty) {
      return `Thank you for reporting issue ${snagCode}. Based on warranty ${matchedWarranty.code} (valid until ${matchedWarranty.warrantyEndOn}), this item qualifies for warranty service. Our technical team will confirm the on-site schedule with you shortly.`;
    }
    if (verdict === 'out_of_warranty') {
      const ref =
        matchedWarranty && (matchedWarranty.status === 'voided' || matchedWarranty.status === 'closed')
          ? ` (warranty ${matchedWarranty.code} is ${matchedWarranty.status})`
          : matchedWarranty && matchedWarranty.expiredAsOfToday
            ? ` (warranty ${matchedWarranty.code} ended ${matchedWarranty.warrantyEndOn})`
            : '';
      return `Thank you for reporting issue ${snagCode}. This item is currently outside active warranty coverage${ref}. We will inspect the site and send a written cost estimate for your approval before starting any billable repair.`;
    }
    return `Thank you for reporting issue ${snagCode}. Our technical team is scheduling an on-site inspection to verify whether this item falls within warranty scope and will send you a clear confirmation before proceeding.`;
  }

  if (verdict === 'in_warranty' && matchedWarranty) {
    return `Cảm ơn Quý khách đã phản hồi sự cố ${snagCode}. Căn cứ phiếu bảo hành ${matchedWarranty.code} (hiệu lực đến ${matchedWarranty.warrantyEndOn}), hạng mục này thuộc phạm vi bảo hành. Đội kỹ thuật sẽ liên hệ xác nhận lịch kiểm tra và khắc phục trong thời gian sớm nhất.`;
  }
  if (verdict === 'out_of_warranty') {
    const ref =
      matchedWarranty && (matchedWarranty.status === 'voided' || matchedWarranty.status === 'closed')
        ? ` (phiếu ${matchedWarranty.code} đã đóng hoặc hủy)`
        : matchedWarranty && matchedWarranty.expiredAsOfToday
          ? ` (phiếu ${matchedWarranty.code} đã hết hạn ngày ${matchedWarranty.warrantyEndOn})`
          : '';
    return `Cảm ơn Quý khách đã phản hồi sự cố ${snagCode}. Hạng mục này hiện nằm ngoài phạm vi bảo hành miễn phí${ref}. Chúng tôi sẽ khảo sát thực tế và gửi bảng dự toán chi phí để Quý khách xác nhận trước khi triển khai sửa chữa.`;
  }
  return `Cảm ơn Quý khách đã phản hồi sự cố ${snagCode}. Đội kỹ thuật sẽ sắp xếp khảo sát thực tế để xác minh phạm vi bảo hành và gửi phương án xử lý cụ thể để Quý khách xác nhận trước khi thực hiện.`;
}

function buildDeterministicQuoteLines(args: {
  locale: 'vi' | 'en';
  verdict: ProjectWarrantyAdvisorVerdict;
  snagCode: string;
  hourlyRate: string | null;
}): ProjectWarrantyAdvisorQuoteLine[] {
  if (args.verdict === 'in_warranty') {
    return [];
  }

  const parsedRate = args.hourlyRate ? money(args.hourlyRate) : ZERO;
  const effectiveRate = parsedRate.greaterThan(0) ? parsedRate : ZERO;
  const inspectionTotal = effectiveRate.mul(INSPECTION_HOURS_QTY);
  const unitPriceStr = formatDecimal4(effectiveRate);
  const totalStr = formatDecimal4(inspectionTotal);
  const zeroStr = formatDecimal4(ZERO);

  if (args.locale === 'en') {
    const rateNote = effectiveRate.greaterThan(0)
      ? 'Estimated from project hourly cost rate; confirm final billable rate before quoting.'
      : 'Project hourly rate is not configured; enter confirmed unit price before sending quote.';
    return [
      {
        description: `On-site technical inspection and rectification labor (${args.snagCode})`,
        unit: 'hour',
        quantity: formatDecimal4(INSPECTION_HOURS_QTY),
        estimatedUnitPrice: unitPriceStr,
        estimatedTotal: totalStr,
        rationale: rateNote,
      },
      {
        description: `Replacement materials and consumables allowance (${args.snagCode})`,
        unit: 'lot',
        quantity: formatDecimal4(REMEDIATION_LOT_QTY),
        estimatedUnitPrice: zeroStr,
        estimatedTotal: zeroStr,
        rationale: 'Placeholder lot pending on-site bill of materials verification by manager.',
      },
    ];
  }

  const rateNote = effectiveRate.greaterThan(0)
    ? 'Tạm tính theo đơn giá giờ chuẩn của dự án; cần quản lý xác nhận đơn giá bán trước khi gửi khách.'
    : 'Dự án chưa cấu hình đơn giá giờ; cần quản lý nhập đơn giá thực tế trước khi gửi báo giá.';
  return [
    {
      description: `Nhân công khảo sát kỹ thuật và khắc phục lỗi (${args.snagCode})`,
      unit: 'giờ',
      quantity: formatDecimal4(INSPECTION_HOURS_QTY),
      estimatedUnitPrice: unitPriceStr,
      estimatedTotal: totalStr,
      rationale: rateNote,
    },
    {
      description: `Vật tư thay thế và phụ kiện phát sinh (${args.snagCode})`,
      unit: 'gói',
      quantity: formatDecimal4(REMEDIATION_LOT_QTY),
      estimatedUnitPrice: zeroStr,
      estimatedTotal: zeroStr,
      rationale: 'Mục dự kiến để quản lý cập nhật khối lượng vật tư sau khi khảo sát thực tế.',
    },
  ];
}

function buildDeterministicHighlights(args: {
  locale: 'vi' | 'en';
  snag: ProjectWarrantyAdvisorSnagSnapshot;
  matchedWarranty: ProjectWarrantyAdvisorWarrantySnapshot | null;
  flags: readonly ProjectWarrantyAdvisorFlagCode[];
  candidateCount: number;
}): string[] {
  const { locale, snag, matchedWarranty, flags, candidateCount } = args;
  const out: string[] = [];

  if (locale === 'en') {
    if (matchedWarranty) {
      out.push(
        `Matched warranty ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} to ${matchedWarranty.warrantyEndOn}, status ${matchedWarranty.status}).`,
      );
    } else {
      out.push('No active project warranty matched this defect as of today.');
    }
    if (flags.includes('SLA_BREACHED')) {
      out.push(`Defect ${snag.code} has breached its response SLA and requires immediate follow-up.`);
    } else if (flags.includes('CRITICAL_DEFECT')) {
      out.push(`Defect ${snag.code} is marked critical severity and should be prioritized for dispatch.`);
    }
    if (flags.includes('PORTAL_TAINTED_DEFECT')) {
      out.push('Submitted via external client portal; verify details on site before approving any cost or scope change.');
    }
    if (flags.includes('OUT_OF_SCOPE_SIGNAL')) {
      out.push('Defect description includes potential out-of-scope damage indicators.');
    }
    if (out.length < 2) {
      out.push(
        candidateCount > 0
          ? `Identified ${candidateCount} candidate dispatch target(s) from project members and prior work orders.`
          : 'No prior subcontractor or assigned member found; assign a project member manually.',
      );
    }
    return out.slice(0, 5);
  }

  if (matchedWarranty) {
    out.push(
      `Đối chiếu phiếu bảo hành ${matchedWarranty.code} (${matchedWarranty.warrantyStartOn} đến ${matchedWarranty.warrantyEndOn}, trạng thái ${matchedWarranty.status}).`,
    );
  } else {
    out.push('Không tìm thấy phiếu bảo hành còn hiệu lực cho lỗi này tại ngày hôm nay.');
  }
  if (flags.includes('SLA_BREACHED')) {
    out.push(`Lỗi ${snag.code} đã quá hạn SLA phản hồi và cần xử lý khẩn.`);
  } else if (flags.includes('CRITICAL_DEFECT')) {
    out.push(`Lỗi ${snag.code} ở mức độ nghiêm trọng (critical), cần ưu tiên phân công sớm.`);
  }
  if (flags.includes('PORTAL_TAINTED_DEFECT')) {
    out.push('Phản hồi được gửi từ cổng khách hàng bên ngoài; cần xác minh thực tế trước khi duyệt chi phí hoặc phạm vi.');
  }
  if (flags.includes('OUT_OF_SCOPE_SIGNAL')) {
    out.push('Nội dung mô tả có dấu hiệu hư hỏng ngoài phạm vi bảo hành tiêu chuẩn.');
  }
  if (out.length < 2) {
    out.push(
      candidateCount > 0
        ? `Đã xác định ${candidateCount} ứng viên điều phối từ thành viên dự án và lệnh thầu phụ trước đó.`
        : 'Chưa có nhà thầu phụ hoặc người phụ trách trước đó; quản lý cần chọn nhân sự xử lý thủ công.',
    );
  }
  return out.slice(0, 5);
}

export const projectWarrantyAdvisorSource = defineQuery({
  name: 'projects.warranty.advisor_source',
  access: READERS,
  input: zProjectWarrantyAdvisorInput,
  handler: async (ctx, input): Promise<ProjectWarrantyAdvisorSource> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const locale: 'vi' | 'en' = input.locale ?? 'vi';

    const snagResult = await sql<RawSnagAdvisorRow>`
      SELECT
        id, code, title, description, location, severity, status, origin, tainted,
        coverage_verdict, warranty_id, reporter_name, reporter_contact,
        assignee_user_id, linked_work_order_id, due_on, sla_due_at, resolution_note, created_at
      FROM ludy_projects.project_snag
      WHERE org_id = ${ctx.orgId}
        AND project_id = ${input.projectId}
        AND id = ${input.snagId}
      LIMIT 1
    `.execute(ctx.trx);

    const snagRow = snagResult.rows[0];
    if (!snagRow) {
      throw new DomainError(
        'PROJECT_SNAG_NOT_FOUND',
        404,
        'Không tìm thấy mục lỗi / nghiệm thu (snag) này trong dự án',
      );
    }

    const [warrantiesResult, membersResult, workOrdersResult, aiAccess, aiMeta] = await Promise.all([
      sql<RawWarrantyAdvisorRow>`
        SELECT
          id, code, title, scope_md, warranty_start_on, warranty_end_on,
          sla_response_hours, sla_resolution_hours, retention_currency, status
        FROM ludy_projects.project_warranty
        WHERE org_id = ${ctx.orgId}
          AND project_id = ${input.projectId}
        ORDER BY (id = ${snagRow.warranty_id}::uuid) DESC NULLS LAST, warranty_end_on DESC, seq_no ASC
        LIMIT ${PROJECT_WARRANTY_ADVISOR_WARRANTIES_SCAN_MAX}
      `.execute(ctx.trx),
      sql<RawMemberRow>`
        SELECT user_id
        FROM ludy_projects.project_member
        WHERE org_id = ${ctx.orgId}
          AND project_id = ${input.projectId}
        ORDER BY created_at ASC
        LIMIT ${PROJECT_WARRANTY_ADVISOR_MEMBERS_SCAN_MAX}
      `.execute(ctx.trx),
      sql<RawWorkOrderCandidateRow>`
        SELECT id, vendor_name, vendor_contact, vendor_tax_code, title, scope_md, status
        FROM ludy_projects.project_work_order
        WHERE org_id = ${ctx.orgId}
          AND project_id = ${input.projectId}
          AND status <> 'cancelled'
        ORDER BY created_at DESC
        LIMIT ${PROJECT_WARRANTY_ADVISOR_SUBCONTRACTORS_SCAN_MAX}
      `.execute(ctx.trx),
      checkProjectsVyAccess(ctx, { requireNotes: false }),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const asOfDate = aiMeta.todayVn;
    const reportedOn = toVnLocalDate(snagRow.created_at);

    const dynamicRedactTokens: string[] = [];
    if (snagRow.reporter_name) dynamicRedactTokens.push(snagRow.reporter_name);
    if (snagRow.reporter_contact) dynamicRedactTokens.push(snagRow.reporter_contact);
    for (const wo of workOrdersResult.rows) {
      if (wo.vendor_name) dynamicRedactTokens.push(wo.vendor_name);
      if (wo.vendor_contact) dynamicRedactTokens.push(wo.vendor_contact);
      if (wo.vendor_tax_code) dynamicRedactTokens.push(wo.vendor_tax_code);
    }

    const cleanProjectName =
      stripWarrantyAdvisorPii(project.name, 160, dynamicRedactTokens) || 'Project';
    const cleanSnagTitle =
      stripWarrantyAdvisorPii(snagRow.title, 200, dynamicRedactTokens) || snagRow.code;
    const cleanSnagDescription =
      stripWarrantyAdvisorPii(snagRow.description, 600, dynamicRedactTokens) || null;
    const cleanSnagLocation =
      stripWarrantyAdvisorPii(snagRow.location, 160, dynamicRedactTokens) || null;
    const cleanResolutionNote =
      stripWarrantyAdvisorPii(snagRow.resolution_note, 300, dynamicRedactTokens) || null;

    const nowMs = Date.now();
    const slaDueMs = snagRow.sla_due_at ? new Date(snagRow.sla_due_at).getTime() : NaN;
    const isUnresolved = snagRow.status === 'open' || snagRow.status === 'in_progress';
    const slaBreached = isUnresolved && Number.isFinite(slaDueMs) && slaDueMs < nowMs;

    const snag: ProjectWarrantyAdvisorSnagSnapshot = {
      id: snagRow.id,
      code: snagRow.code,
      title: cleanSnagTitle,
      description: cleanSnagDescription,
      location: cleanSnagLocation,
      severity: snagRow.severity,
      status: snagRow.status,
      origin: snagRow.origin,
      tainted: snagRow.tainted || snagRow.origin === 'portal_defect',
      currentCoverageVerdict: snagRow.coverage_verdict,
      linkedWarrantyId: snagRow.warranty_id,
      assigneeUserId: snagRow.assignee_user_id,
      linkedWorkOrderId: snagRow.linked_work_order_id,
      dueOn: snagRow.due_on ? toDateString(snagRow.due_on) : null,
      reportedOn,
      slaBreached,
      resolutionNote: cleanResolutionNote,
    };

    const warrantyFullTokensById = new Map<string, KeywordTokenSet>();
    const warrantyExcludedTokensById = new Map<string, KeywordTokenSet>();
    const warrantyHasOpaqueExclusionById = new Map<string, boolean>();
    const warranties: ProjectWarrantyAdvisorWarrantySnapshot[] = warrantiesResult.rows.map((row) => {
      const startOn = toDateString(row.warranty_start_on);
      const endOn = toDateString(row.warranty_end_on);
      const isClosedOrVoided = row.status === 'voided' || row.status === 'closed';
      // Judge warranty coverage by the date the defect was reported (not assessment day),
      // so a defect reported before expiry remains eligible even if assessed after expiry.
      const inDateWindow =
        !isClosedOrVoided && reportedOn >= startOn && reportedOn <= endOn;
      const expiredAsOfToday = !isClosedOrVoided && reportedOn > endOn;
      const cleanTitle = stripWarrantyAdvisorPii(row.title, 160, dynamicRedactTokens) || row.code;
      // Split exclusion blocks/clauses from raw scope_md BEFORE stripWarrantyAdvisorPii flattens
      // newlines so multi-line exclusion headings + bullets are separated cleanly. Keep dynamic
      // vendor/reporter redaction for prompt-forwarded fields only, while server-only scope tokens
      // omit dynamicRedactTokens so a vendor named "Điện nước" never erases trade matching.
      const fullStrippedScope = stripWarrantyAdvisorPii(row.scope_md, 8000, dynamicRedactTokens);
      const { positiveScope, excludedScope } = splitWarrantyScopeClauses(row.scope_md ?? '');
      const titleForTokens = stripWarrantyAdvisorPii(row.title, 160) || row.code;
      const positiveScopeForTokens = stripWarrantyAdvisorPii(positiveScope, 8000);
      const positiveTokens = tokenizeKeywords(`${titleForTokens} ${positiveScopeForTokens}`);
      // Strip exclusion trigger phrases and split into individual excluded items before tokenizing
      // so trigger words ("loại", "áp", "exclusions") never pollute tokens and mixed exclusion
      // lists ("loại trừ thiết bị điện và bóng đèn") still flag an opaque item conservatively.
      const excludedWithoutTriggers = excludedScope.replace(
        new RegExp(EXCLUSION_TRIGGER_RE.source, 'giu'),
        ' ',
      );
      const excludedExact = new Set<string>();
      const excludedFolded = new Set<string>();
      let excludedHasDiacritics = false;
      let hasOpaqueExclusionItem = false;
      for (const rawItem of excludedWithoutTriggers.split(EXCLUDED_ITEM_SPLIT_RE)) {
        const itemText = stripWarrantyAdvisorPii(rawItem, 1000);
        if (!itemText) continue;
        const itemTokens = tokenizeKeywords(itemText);
        if (itemTokens.hasDiacritics) excludedHasDiacritics = true;
        let itemHasOverlap = false;
        let itemDistinctCount = 0;
        for (const tok of itemTokens.exact) {
          const asc = foldAscii(tok);
          const coveredInPositive =
            positiveTokens.hasDiacritics && itemTokens.hasDiacritics
              ? positiveTokens.exact.has(tok)
              : positiveTokens.folded.has(asc);
          if (coveredInPositive) {
            itemHasOverlap = true;
          } else if (!EXCLUSION_GENERIC_WORDS.has(asc)) {
            excludedExact.add(tok);
            excludedFolded.add(asc);
            itemDistinctCount += 1;
          }
        }
        if (itemHasOverlap && itemDistinctCount === 0) {
          hasOpaqueExclusionItem = true;
        }
      }
      const excludedTokens: KeywordTokenSet = {
        hasDiacritics: excludedHasDiacritics,
        exact: excludedExact,
        folded: excludedFolded,
      };
      // Mark opaque when any excluded item had trade tokens overlapping positiveTokens and left
      // no distinct excluded token; purely generic wear-and-tear items stay handled by hasOutOfScopeSignal.
      warrantyHasOpaqueExclusionById.set(row.id, hasOpaqueExclusionItem);
      warrantyFullTokensById.set(row.id, positiveTokens);
      warrantyExcludedTokensById.set(row.id, excludedTokens);
      return {
        id: row.id,
        code: row.code,
        title: cleanTitle,
        scopeSummary: fullStrippedScope.slice(0, 400) || null,
        warrantyStartOn: startOn,
        warrantyEndOn: endOn,
        slaResponseHours: row.sla_response_hours,
        slaResolutionHours: row.sla_resolution_hours,
        status: row.status,
        inDateWindow,
        expiredAsOfToday,
      };
    });

    // Intentionally exclude snag.location from scope-evidence tokens so a shared room/area name
    // ("Phòng khách" vs "Bảo hành văn phòng") never proves trade coverage. Omit dynamicRedactTokens
    // on server-only tokens so a vendor named after a trade ("Điện nước") cannot erase trade tokens.
    const snagTokens = tokenizeKeywords(
      [
        stripWarrantyAdvisorPii(snagRow.title, 200),
        stripWarrantyAdvisorPii(snagRow.description, 4000),
      ].join(' '),
    );
    // Run out-of-scope detection on the full raw fields before truncation so exclusions past
    // character 600 are never silently missed.
    const rawSnagFieldsForScopeCheck = [
      snagRow.title,
      snagRow.description,
      snagRow.location,
      snagRow.resolution_note,
    ];

    const warrantyScopeScore = (w: ProjectWarrantyAdvisorWarrantySnapshot): number =>
      tokenOverlapScore(
        snagTokens,
        warrantyFullTokensById.get(w.id) ?? tokenizeKeywords(`${w.title} ${w.scopeSummary ?? ''}`),
      );
    const warrantyTradeOverlap = (
      a: ProjectWarrantyAdvisorWarrantySnapshot,
      b: ProjectWarrantyAdvisorWarrantySnapshot,
    ): number =>
      tokenOverlapScore(
        warrantyFullTokensById.get(a.id) ?? tokenizeKeywords(`${a.title} ${a.scopeSummary ?? ''}`),
        warrantyFullTokensById.get(b.id) ?? tokenizeKeywords(`${b.title} ${b.scopeSummary ?? ''}`),
      );

    const activeInWindow = warranties.filter((w) => w.inDateWindow);
    const hasGeneralActiveScope = (candidate: ProjectWarrantyAdvisorWarrantySnapshot): boolean => {
      const tokens = warrantyFullTokensById.get(candidate.id);
      return tokens !== undefined && tokens.exact.size === 0 && tokens.folded.size === 0;
    };
    let matchedWarranty: ProjectWarrantyAdvisorWarrantySnapshot | null = null;
    let linkedVoidedOrClosed: ProjectWarrantyAdvisorWarrantySnapshot | null = null;
    let rematchedFromExpired: ProjectWarrantyAdvisorWarrantySnapshot | null = null;
    let rematchedFromExpiredReason: 'renewal' | 'other_active' | 'general' | null = null;
    let rematchedFromPortalAutoLink = false;
    let matchNeedsScopeEvidence = false;

    if (snag.linkedWarrantyId) {
      const linked = warranties.find((w) => w.id === snag.linkedWarrantyId) ?? null;
      if (linked && (linked.status === 'voided' || linked.status === 'closed')) {
        linkedVoidedOrClosed = linked;
      } else if (linked && linked.expiredAsOfToday) {
        // If an expired linked warranty has an active renewal sharing both defect tokens and
        // trade tokens with the expired warranty, or another active warranty matching the defect
        // (or having a general undecidable scope), rematch conservatively for inspection.
        let bestRenewal: ProjectWarrantyAdvisorWarrantySnapshot | null = null;
        let bestRenewalScore = 0;
        let bestRenewalTradeOverlap = 0;
        let bestOtherActive: ProjectWarrantyAdvisorWarrantySnapshot | null = null;
        let bestOtherActiveScore = 0;
        for (const candidate of activeInWindow) {
          const candScore = warrantyScopeScore(candidate);
          const tradeOverlap = warrantyTradeOverlap(candidate, linked);
          if (
            candScore > 0 &&
            tradeOverlap > 0 &&
            (candScore > bestRenewalScore ||
              (candScore === bestRenewalScore && tradeOverlap > bestRenewalTradeOverlap))
          ) {
            bestRenewal = candidate;
            bestRenewalScore = candScore;
            bestRenewalTradeOverlap = tradeOverlap;
          }
          if (candScore > bestOtherActiveScore) {
            bestOtherActive = candidate;
            bestOtherActiveScore = candScore;
          }
        }
        if (bestRenewal) {
          matchedWarranty = bestRenewal;
          rematchedFromExpired = linked;
          rematchedFromExpiredReason = 'renewal';
        } else if (bestOtherActive) {
          matchedWarranty = bestOtherActive;
          rematchedFromExpired = linked;
          rematchedFromExpiredReason = 'other_active';
        } else {
          const generalActiveRenewal = activeInWindow.find(hasGeneralActiveScope);
          if (generalActiveRenewal) {
            matchedWarranty = generalActiveRenewal;
            rematchedFromExpired = linked;
            rematchedFromExpiredReason = 'general';
          } else {
            matchedWarranty = linked;
          }
        }
      } else {
        matchedWarranty = linked;
        // Portal defect intake auto-links the latest-ending active warranty without scope checking.
        // If that warranty has zero scope overlap and another active warranty matches the defect's
        // trade, rematch conservatively to the matching warranty while keeping needs_inspection
        // so a manager verifies and confirms relinking.
        if (snag.origin === 'portal_defect') {
          matchNeedsScopeEvidence = true;
          if (linked?.inDateWindow && warrantyScopeScore(linked) === 0) {
            let bestPortalMatch: ProjectWarrantyAdvisorWarrantySnapshot | null = null;
            let bestPortalScore = 0;
            for (const candidate of activeInWindow) {
              if (candidate.id === linked.id) continue;
              const score = warrantyScopeScore(candidate);
              if (score > bestPortalScore) {
                bestPortalMatch = candidate;
                bestPortalScore = score;
              }
            }
            if (bestPortalMatch) {
              matchedWarranty = bestPortalMatch;
              rematchedFromPortalAutoLink = true;
            }
          }
        }
      }
    }
    if (!matchedWarranty && warranties.length > 0) {
      if (activeInWindow.length > 0) {
        const bestActive = activeInWindow.reduce((best, candidate) => {
          return warrantyScopeScore(candidate) > warrantyScopeScore(best) ? candidate : best;
        }, activeInWindow[0]!);
        if (linkedVoidedOrClosed) {
          // For a voided/closed linked warranty, rematch only to an active warranty with positive
          // scope overlap or a general scope; otherwise keep the linked warranty (never mislabel
          // an unrelated active trade warranty as its replacement) while still forcing inspection.
          if (warrantyScopeScore(bestActive) > 0) {
            matchedWarranty = bestActive;
          } else {
            const generalActive = activeInWindow.find(hasGeneralActiveScope);
            matchedWarranty = generalActive ?? linkedVoidedOrClosed;
          }
        } else {
          matchedWarranty = bestActive;
          matchNeedsScopeEvidence = true;
        }
      } else if (linkedVoidedOrClosed) {
        matchedWarranty = linkedVoidedOrClosed;
      } else {
        // When no active warranty exists for an unlinked defect, cite an inactive warranty
        // ONLY if its scope overlaps the defect's trade; otherwise leave matchedWarranty null
        // so unrelated expired warranties are never cited in the client reply.
        const nonVoided = warranties.filter((w) => w.status !== 'voided');
        let bestInactive: ProjectWarrantyAdvisorWarrantySnapshot | null = null;
        let bestInactiveScore = 0;
        for (const candidate of nonVoided) {
          const score = warrantyScopeScore(candidate);
          if (score > bestInactiveScore) {
            bestInactive = candidate;
            bestInactiveScore = score;
          }
        }
        matchedWarranty = bestInactive;
      }
    }

    // If matchedWarranty is expired/voided (or a closed warranty outside report date), check
    // whether another closed warranty covered reportedOn with positive scope overlap; rematch
    // conservatively to that closed warranty so the manager inspects before declaring out_of_warranty.
    if (
      matchedWarranty &&
      !matchedWarranty.inDateWindow &&
      !(
        matchedWarranty.status === 'closed' &&
        reportedOn >= matchedWarranty.warrantyStartOn &&
        reportedOn <= matchedWarranty.warrantyEndOn
      )
    ) {
      let bestClosedCover: ProjectWarrantyAdvisorWarrantySnapshot | null = null;
      let bestClosedScore = 0;
      for (const candidate of warranties) {
        if (
          candidate.id === matchedWarranty.id ||
          candidate.status !== 'closed' ||
          reportedOn < candidate.warrantyStartOn ||
          reportedOn > candidate.warrantyEndOn
        ) {
          continue;
        }
        const score = warrantyScopeScore(candidate);
        if (score > bestClosedScore) {
          bestClosedCover = candidate;
          bestClosedScore = score;
        }
      }
      if (bestClosedCover) {
        matchedWarranty = bestClosedCover;
      }
    }

    const rematchedFromVoidedOrClosed = Boolean(
      linkedVoidedOrClosed && matchedWarranty && matchedWarranty.id !== linkedVoidedOrClosed.id,
    );
    const anyActiveInWindow = activeInWindow.length > 0;
    const voidedOrClosedWithUnmatchedActive = Boolean(
      linkedVoidedOrClosed &&
        matchedWarranty &&
        matchedWarranty.id === linkedVoidedOrClosed.id &&
        anyActiveInWindow,
    );
    const closedWithinReportWindow = Boolean(
      matchedWarranty &&
        matchedWarranty.status === 'closed' &&
        reportedOn >= matchedWarranty.warrantyStartOn &&
        reportedOn <= matchedWarranty.warrantyEndOn,
    );
    const inferredMatchLacksScopeEvidence = Boolean(
      matchNeedsScopeEvidence &&
        matchedWarranty?.inDateWindow &&
        warrantyScopeScore(matchedWarranty) === 0,
    );

    const flags: ProjectWarrantyAdvisorFlagCode[] = [];
    if (matchedWarranty?.inDateWindow) {
      flags.push('WITHIN_WARRANTY_WINDOW');
      if (rematchedFromVoidedOrClosed) {
        flags.push('WARRANTY_VOIDED_OR_CLOSED');
      }
      if (rematchedFromExpired) {
        flags.push('WARRANTY_EXPIRED');
      }
    } else if (matchedWarranty && (matchedWarranty.status === 'voided' || matchedWarranty.status === 'closed')) {
      flags.push('WARRANTY_VOIDED_OR_CLOSED');
    } else if (matchedWarranty?.expiredAsOfToday) {
      flags.push('WARRANTY_EXPIRED');
    }
    if (!anyActiveInWindow) {
      flags.push('NO_ACTIVE_WARRANTY');
    }
    const matchedWarrantyExclusionOverlap = Boolean(
      matchedWarranty?.inDateWindow &&
        tokenOverlapScore(
          snagTokens,
          warrantyExcludedTokensById.get(matchedWarranty.id) ?? EMPTY_KEYWORD_TOKENS,
        ) > 0,
    );
    const matchedWarrantyHasOpaqueExclusion = Boolean(
      matchedWarranty?.inDateWindow && warrantyHasOpaqueExclusionById.get(matchedWarranty.id),
    );
    if (hasOutOfScopeSignal(rawSnagFieldsForScopeCheck) || matchedWarrantyExclusionOverlap) {
      flags.push('OUT_OF_SCOPE_SIGNAL');
    }
    if (snag.slaBreached) {
      flags.push('SLA_BREACHED');
    }
    if (snag.severity === 'critical') {
      flags.push('CRITICAL_DEFECT');
    }
    if (snag.tainted) {
      flags.push('PORTAL_TAINTED_DEFECT');
    }

    const anyClosedCoveredReportDate = warranties.some(
      (w) =>
        w.status === 'closed' &&
        reportedOn >= w.warrantyStartOn &&
        reportedOn <= w.warrantyEndOn,
    );
    let deterministicCoverageVerdict: ProjectWarrantyAdvisorVerdict;
    if (!matchedWarranty) {
      deterministicCoverageVerdict = anyClosedCoveredReportDate
        ? 'needs_inspection'
        : 'out_of_warranty';
    } else if (matchedWarranty.inDateWindow) {
      deterministicCoverageVerdict =
        rematchedFromVoidedOrClosed ||
        rematchedFromExpired !== null ||
        rematchedFromPortalAutoLink ||
        inferredMatchLacksScopeEvidence ||
        matchedWarrantyHasOpaqueExclusion ||
        flags.includes('OUT_OF_SCOPE_SIGNAL')
          ? 'needs_inspection'
          : 'in_warranty';
    } else if (
      closedWithinReportWindow ||
      voidedOrClosedWithUnmatchedActive ||
      anyClosedCoveredReportDate
    ) {
      // Defect was reported during a warranty term before closing, or another active project
      // warranty exists alongside the voided/closed link; require manager inspection.
      deterministicCoverageVerdict = 'needs_inspection';
    } else if (
      matchedWarranty.expiredAsOfToday ||
      matchedWarranty.status === 'voided' ||
      matchedWarranty.status === 'closed'
    ) {
      deterministicCoverageVerdict = 'out_of_warranty';
    } else {
      deterministicCoverageVerdict = 'needs_inspection';
    }

    const candidates: ProjectWarrantyAdvisorCandidate[] = [];
    const displayLabelsByTargetId: Record<string, string> = {};
    const vendorNamesByTargetId: Record<string, string> = {};
    const seenMembers = new Set<string>();
    const memberRoleHintById = new Map<string, string>();
    const addMemberCandidate = (memberUserId: string | null | undefined, roleKey: 'assignee' | 'owner' | 'member') => {
      if (!memberUserId || seenMembers.has(memberUserId)) return;
      seenMembers.add(memberUserId);
      const idx = seenMembers.size;
      const roleHint =
        locale === 'en'
          ? roleKey === 'assignee'
            ? 'Current Assignee'
            : roleKey === 'owner'
              ? 'Project Owner'
              : 'Project Member'
          : roleKey === 'assignee'
            ? 'Người phụ trách hiện tại'
            : roleKey === 'owner'
              ? 'Chủ dự án'
              : 'Thành viên dự án';
      memberRoleHintById.set(memberUserId, roleHint);
      const label =
        locale === 'en'
          ? `Member #${idx} (${roleHint})`
          : `Thành viên #${idx} (${roleHint})`;
      candidates.push({
        kind: 'member',
        targetId: memberUserId,
        label,
        roleHint,
        keywordMatchScore: roleKey === 'assignee' ? 3 : roleKey === 'owner' ? 2 : 1,
      });
    };

    addMemberCandidate(snag.assigneeUserId, 'assignee');
    addMemberCandidate(project.owner_user_id, 'owner');
    for (const row of membersResult.rows) {
      if (seenMembers.size >= PROJECT_WARRANTY_ADVISOR_MEMBERS_SCAN_MAX) break;
      addMemberCandidate(row.user_id, 'member');
    }

    const memberIds = [...seenMembers];
    if (memberIds.length > 0) {
      const profileRows = await sql<{
        user_id: string;
        display_name: string | null;
        email: string | null;
      }>`
        SELECT user_id, display_name, email
        FROM ludy_kernel.member_profiles(${memberIds}::uuid[])
      `.execute(ctx.trx);
      for (const row of profileRows.rows) {
        const rawName = (row.display_name?.trim() || row.email?.trim() || '')
          .replace(/[\r\n\t]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (!rawName) continue;
        const roleHint = memberRoleHintById.get(row.user_id);
        displayLabelsByTargetId[row.user_id] = (
          roleHint ? `${rawName} (${roleHint})` : rawName
        ).slice(0, 160);
      }
    }

    let subIdx = 0;
    for (const wo of workOrdersResult.rows) {
      subIdx += 1;
      const cleanTitle =
        stripWarrantyAdvisorPii(wo.title, 90, dynamicRedactTokens) ||
        (locale === 'en' ? `Work Order #${subIdx}` : `Lệnh thầu phụ #${subIdx}`);
      const overlap = tokenOverlapScore(
        snagTokens,
        tokenizeKeywords(
          `${stripWarrantyAdvisorPii(wo.title, 90)} ${stripWarrantyAdvisorPii(wo.scope_md, 200)}`,
        ),
      );
      const isLinkedWo = snag.linkedWorkOrderId === wo.id;
      const label =
        locale === 'en'
          ? `Subcontractor #${subIdx} (${cleanTitle})`
          : `Nhà thầu phụ #${subIdx} (${cleanTitle})`;
      const cleanVendorName = wo.vendor_name
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleanVendorName) {
        displayLabelsByTargetId[wo.id] = `${cleanVendorName} (${cleanTitle})`.slice(0, 160);
        vendorNamesByTargetId[wo.id] = cleanVendorName.slice(0, 160);
      }
      candidates.push({
        kind: 'subcontractor',
        targetId: wo.id,
        label: label.slice(0, 160),
        roleHint: cleanTitle,
        keywordMatchScore: overlap + (isLinkedWo ? 5 : 0),
      });
    }

    const urgentPriority: ProjectWarrantyAdvisorPriority =
      snag.severity === 'critical' || snag.slaBreached ? 'high' : 'medium';

    const rankedCandidates = [...candidates].sort((a, b) => {
      if (b.keywordMatchScore !== a.keywordMatchScore) {
        return b.keywordMatchScore - a.keywordMatchScore;
      }
      if (a.kind !== b.kind) {
        return a.kind === 'subcontractor' ? -1 : 1;
      }
      return a.targetId.localeCompare(b.targetId);
    });

    const deterministicDispatchRecommendations: ProjectWarrantyAdvisorDispatchRecommendation[] =
      rankedCandidates.slice(0, Math.min(3, PROJECT_WARRANTY_ADVISOR_DISPATCH_MAX)).map((cand, index) => {
        const priority: ProjectWarrantyAdvisorPriority =
          index === 0 ? urgentPriority : index === 1 ? 'medium' : 'low';
        let rationale: string;
        if (cand.kind === 'subcontractor') {
          rationale =
            locale === 'en'
              ? cand.keywordMatchScore > 0
                ? `Prior project work order closely matches defect trade (${cand.roleHint}).`
                : `Prior project subcontractor (${cand.roleHint}) available for trade rectification.`
              : cand.keywordMatchScore > 0
                ? `Lệnh thầu phụ trước đó khớp hạng mục lỗi (${cand.roleHint}).`
                : `Nhà thầu phụ đã tham gia dự án (${cand.roleHint}), phù hợp phối hợp xử lý.`;
        } else {
          rationale =
            locale === 'en'
              ? `Internal ${cand.roleHint.toLowerCase()} to coordinate site inspection and warranty verification.`
              : `${cand.roleHint} nội bộ phù hợp điều phối kiểm tra hiện trường và xác minh bảo hành.`;
        }
        return {
          kind: cand.kind,
          targetId: cand.targetId,
          label: cand.label,
          rationale: rationale.slice(0, 260),
          priority,
        };
      });

    const currency = resolveCurrency(project.budget_currency);
    const hourlyRate = project.default_hourly_cost_rate
      ? formatDecimal4(money(project.default_hourly_cost_rate))
      : null;

    const deterministicCoverageRationale = buildDeterministicRationale({
      locale,
      snagCode: snag.code,
      reportedOn,
      verdict: deterministicCoverageVerdict,
      matchedWarranty,
      rematchedFromVoidedOrClosed,
      voidedOrClosedWithUnmatchedActive,
      rematchedFromExpired,
      rematchedFromExpiredReason,
      rematchedFromPortalAutoLink,
      closedWithinReportWindow,
      anyClosedCoveredReportDate,
      inferredMatchLacksScopeEvidence,
      flags,
    });
    const deterministicClientReplyDraft = buildDeterministicClientReply({
      locale,
      snagCode: snag.code,
      verdict: deterministicCoverageVerdict,
      matchedWarranty,
    });
    const deterministicOutOfWarrantyQuoteLines = buildDeterministicQuoteLines({
      locale,
      verdict: deterministicCoverageVerdict,
      snagCode: snag.code,
      hourlyRate,
    });
    const deterministicHighlights = buildDeterministicHighlights({
      locale,
      snag,
      matchedWarranty,
      flags,
      candidateCount: candidates.length,
    });

    return {
      projectId: input.projectId,
      projectName: cleanProjectName,
      asOfDate,
      locale,
      currency,
      hourlyRate,
      snag,
      warranties,
      candidates: rankedCandidates,
      displayLabelsByTargetId,
      vendorNamesByTargetId,
      verifiedFlagCodes: flags,
      deterministicCoverageVerdict,
      deterministicMatchedWarrantyId: matchedWarranty?.id ?? null,
      deterministicMatchedWarrantyCode: matchedWarranty?.code ?? null,
      deterministicCoverageRationale,
      deterministicDispatchRecommendations,
      deterministicClientReplyDraft,
      deterministicOutOfWarrantyQuoteLines,
      deterministicHighlights,
      aiAllowed: aiAccess.reason !== 'forbidden',
      aiStopped: aiAccess.reason === 'paused' || aiMeta.aiStopped,
      aiBudgetSpent: aiAccess.reason === 'budget' || aiMeta.aiBudgetSpent,
    };
  },
});

export const projectWarrantyAdvisorQueries: QueryDef<unknown, unknown>[] = [
  projectWarrantyAdvisorSource as unknown as QueryDef<unknown, unknown>,
];
