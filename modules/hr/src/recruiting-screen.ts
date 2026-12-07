// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 14B (#6972, S14-2): Deterministic JD-vs-CV criteria matcher and audited pseudonymized read/audit
// hooks for Ly (`hr.candidate_screen_draft`). Zero PII enters the AI snapshot; erased candidates are refused (422).
import {
  zHrCandidateScreenAsk,
  zHrCandidateScreenAudit,
  type HrCandidateScreenCriterion,
  type HrCandidateScreenExperienceStatus,
  type HrCandidateStage,
  type HrWageComparison,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { Decimal, evaluateCandidateReadiness, type RecruitingStage } from '@ludy/l10n-vn';
import { MANAGERS } from './employees.ts';
import { candidateNotFound } from './recruiting.ts';
import { isHrAiStopped } from './recruiting-offers.ts';

const MAX_JD_CRITERIA = 12;
const MIN_YEARS_RE = /\b(\d{1,2})(?:\s?\+\s?|\s)(?:năm|years?)\s(?:kinh nghiệm|experience|kn\b)/iu;
const REQ_HEADING_RE = /(?:yêu cầu|kỹ năng|requirements?|qualifications?|skills?)\s?:/iu;
const NON_REQ_HEADING_RE =
  /(?:quyền lợi|phúc lợi|mô tả|chế độ|lương|thưởng|địa điểm|thời gian|liên hệ|benefits?|perks?|responsibilities|description|compensation|salary|location)\s?:/iu;
const SECTION_HEADING_END_RE = /^[^:]{2,50}:$/u;

function normalizeToken(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function foldSkillToken(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase();
}

function collapseSpaces(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function tokenizeWords(norm: string): string[] {
  return norm.split(/[\s,;/()]+/).filter((w) => w.length >= 2);
}

const STOP_PHRASE_WORDS = new Set([
  'kinh',
  'nghiem',
  'lam',
  'viec',
  'ky',
  'nang',
  'nhan',
  'vien',
  'cong',
  'ty',
  'va',
  'voi',
  'cho',
  'theo',
  'and',
  'for',
  'with',
  'the',
]);

const GENERIC_SKILL_WORDS = new Set([
  ...STOP_PHRASE_WORDS,
  'ke',
  'toan',
  'hoc',
  'quan',
  'ly',
  'tong',
  'hop',
  'chinh',
  'truong',
  'pho',
  'so',
  'co',
  'ban',
  'cao',
  'cap',
  'thuc',
  'tap',
  'team',
  'work',
  'data',
  'sales',
  'management',
  'senior',
  'junior',
  'intern',
  'staff',
  'manager',
  'lead',
  'system',
  'systems',
  'skill',
  'skills',
  'bao',
  'tai',
]);

function hasContiguousWordPhrase(phrase: readonly string[], target: readonly string[]): boolean {
  if (phrase.length < 2 || phrase.length > target.length) return false;
  if (phrase.every((w) => STOP_PHRASE_WORDS.has(foldSkillToken(w)))) return false;
  for (let i = 0; i <= target.length - phrase.length; i += 1) {
    let matches = true;
    for (let j = 0; j < phrase.length; j += 1) {
      if (target[i + j] !== phrase[j]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

const NOTE_REDACTED = '[redacted]';
const NOTE_FENCE_TAG_RE = /\[\/? ?UNTRUSTED_NOTES ?\]/giu;
const NOTE_EMAIL_RE = /(?<![a-z0-9._%+-])[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,120}\.[a-z]{2,12}(?![\p{L}\p{N}])/giu;
const NOTE_OBFUSCATED_EMAIL_RE =
  /(?<![\p{L}\p{N}._%+-])[a-z0-9_%+-]{1,40}(?:\s?(?:\.|\[\.\]|\(\.\)|\[dot\]|\(dot\))\s?[a-z0-9_%+-]{1,30}){0,4}\s?(?:@|\(at\)|\[at\])\s?[a-z0-9-]{1,40}(?:(?:\s?(?:\.|\[\.\]|\(\.\)|\[dot\]|\(dot\))\s?|\s+dot\s+)[a-z0-9-]{1,30}){1,5}(?![\p{L}\p{N}])/giu;
const NOTE_URL_RE = /(?:https?|ftp|hxxps?):\/\/[^\s<>()]+|\bwww\.[^\s<>()]+/giu;
const NOTE_DOMAIN_TLD =
  'com|vn|net|org|me|ly|io|co|info|app|link|xyz|shop|store|click|top|site|online|page|id|tv|to|gl|be|us|biz|cc|dev|ai|gg|so|gd|ws|pw|tk|ml|ga|cf|edu|gov';
const NOTE_BARE_DOMAIN_RE = new RegExp(
  `(?<![\\p{L}\\p{N}@._-])[a-z0-9-]{1,40}(?:\\.[a-z0-9-]{1,30}){0,4}(?:\\.(?:co|com|net|org|edu|gov)\\.[a-z]{2}|\\.(?:${NOTE_DOMAIN_TLD}))(?![\\p{L}\\p{N}])(?:\\/[^\\s<>()]{0,120})?`,
  'giu',
);
const NOTE_OBFUSCATED_DOMAIN_RE = new RegExp(
  `(?<![\\p{L}\\p{N}@._-])[a-z0-9-]{1,40}(?:(?:\\s?(?:\\[\\.\\]|\\(\\.\\)|\\[dot\\]|\\(dot\\))\\s?|\\s+dot\\s+)[a-z0-9-]{1,30}){0,4}(?:\\s?(?:\\[\\.\\]|\\(\\.\\)|\\[dot\\]|\\(dot\\))\\s?|\\s+dot\\s+)(?:${NOTE_DOMAIN_TLD})(?![\\p{L}\\p{N}])`,
  'giu',
);
const NOTE_INTL_PHONE_RE = /(?<![\p{L}\p{N}])(?:\+|00)\d{1,3}(?:[ .\-()/]?\d){7,12}(?![\p{L}\p{N}])/gu;
const NOTE_PAREN_PHONE_RE = /\(\s?0\d{1,3}\s?\)(?:[ .\-/]?\d){6,9}(?![\p{L}\p{N}])/gu;
const NOTE_VN_PHONE_RE = /(?<![\p{L}\p{N}])0(?:[ .\-()/]?\d){8,10}(?![\p{L}\p{N}])/gu;
const NOTE_GROUPED_DIGITS_RE = /(?<![\p{L}\p{N}])\d{2,6}(?:[ .\-/]\d{2,6}){1,4}(?![\p{L}\p{N}])/gu;
const NOTE_BARE_ID_RE = /(?<![\p{L}\p{N}])\d{9,12}(?![\p{L}\p{N}])/gu;
const NOTE_LABELED_ID_PHONE_RE =
  /(?<![\p{L}\p{N}])((?:sđt|điện thoại|hotline|tel|phone|zalo|cccd|cmnd|căn cước|hộ chiếu|passport|mst|mã số thuế)(?:: |:| số | là | ))(?:[\p{Lu}]{1,2}\d{6,9}|[\d+][\d.\- /]{4,18}\d)(?![\p{L}\p{N}])/giu;
const NOTE_DOB_RE =
  /(?<![\p{L}\p{N}])((?:ngày sinh|năm sinh|sinh ngày|sinh năm|dob|date of birth|birth date)(?:: |:| là | ))(?:\d{1,4}[./-]\d{1,2}(?:[./-]\d{2,4})?|\d{4})(?![\p{L}\p{N}])/giu;
const NOTE_ADDRESS_RE =
  /(?<![\p{L}\p{N}])((?:địa chỉ|chỗ ở|nơi ở|thường trú|tạm trú|hộ khẩu|ngụ tại|trú tại|address)(?:: |:| tại | ))[^.;\n]{3,90}/giu;
const NOTE_LABELED_NAME_RE =
  /(?<![\p{L}\p{N}])((?:Ứng viên|ứng viên|Họ tên|họ tên|Họ và tên|họ và tên|Người giới thiệu|người giới thiệu|Liên hệ|liên hệ|Candidate|candidate|Applicant|applicant|Referred by|referred by|Referrer|referrer|Contact|contact)(?:: |:| ))(?:\p{Lu}{2,15}(?: \p{Lu}{1,15}){1,4}|\p{Lu}\p{Ll}{1,15}(?: \p{Lu}\p{Ll}{0,15}){1,4})(?![\p{L}\p{N}])/gu;
const NOTE_HONORIFIC_NAME_RE =
  /(?<![\p{L}\p{N}])(?<![Tt]i[eế]ng )((?:Anh|anh|Chị|chị|Ông|ông|Bà|bà|Mr\.?|Mrs\.?|Ms\.?|Dr\.?)(?:: |:| ))(?:\p{Lu}{2,15}(?: \p{Lu}{1,15}){0,4}|\p{Lu}\p{Ll}{1,15}(?: \p{Lu}\p{Ll}{0,15}){0,4})(?![\p{L}\p{N}])/gu;
const NOTE_VN_TITLE_FULLNAME_RE =
  /(?<![\p{L}\p{N}])(?:(?:Nguyễn|Trần|Lê|Phạm|Hoàng|Huỳnh|Phan|Vũ|Võ|Đặng|Bùi|Đỗ|Hồ|Ngô|Dương|Lý|Đào|Đoàn|Vương|Trịnh|Trương|Đinh|Lương|Quách|Kiều|Tống|Mạc|Triệu|Nghiêm|Lâm|Mai|Tô|Châu|Tạ|Thái|Hà|Lưu|Tăng|Cao|Diệp|Doãn|Nguyen|Tran|Pham|Hoang|Huynh|Dang|Bui|Duong|Trinh|Truong|Luong|Quach|Kieu|Tong|Trieu|Nghiem|Lam|Thai|Diep|Doan)(?: \p{Lu}\p{Ll}{0,15}){1,4}|Khoa(?: \p{Lu}\p{Ll}{0,15}){2,4})(?![\p{L}\p{N}])/gu;
const NOTE_VN_CAPS_FULLNAME_RE =
  /(?<![\p{L}\p{N}])(?:(?:NGUYỄN|TRẦN|LÊ|PHẠM|HOÀNG|HUỲNH|PHAN|VŨ|VÕ|ĐẶNG|BÙI|ĐỖ|HỒ|NGÔ|DƯƠNG|LÝ|ĐÀO|ĐOÀN|VƯƠNG|TRỊNH|TRƯƠNG|ĐINH|LƯƠNG|QUÁCH|KIỀU|TỐNG|MẠC|TRIỆU|NGHIÊM|LÂM|MAI|TÔ|CHÂU|TẠ|THÁI|HÀ|LƯU|TĂNG|CAO|DIỆP|DOÃN|NGUYEN|TRAN|PHAM|HOANG|HUYNH|DANG|BUI|DUONG|TRINH|TRUONG)(?: \p{Lu}{1,15}){1,4}|KHOA(?: \p{Lu}{1,15}){2,4})(?![\p{L}\p{N}])/gu;

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function scrubCandidateNotesPii(rawNotes: string, forbidden: readonly string[] = []): string {
  let cleaned = rawNotes
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';

  cleaned = cleaned
    .replace(/<{3,}|>{3,}/g, (run) => run.split('').join(' '))
    .replace(NOTE_FENCE_TAG_RE, NOTE_REDACTED)
    .replace(NOTE_EMAIL_RE, NOTE_REDACTED)
    .replace(NOTE_OBFUSCATED_EMAIL_RE, NOTE_REDACTED)
    .replace(NOTE_URL_RE, NOTE_REDACTED)
    .replace(NOTE_BARE_DOMAIN_RE, NOTE_REDACTED)
    .replace(NOTE_OBFUSCATED_DOMAIN_RE, NOTE_REDACTED)
    .replace(NOTE_INTL_PHONE_RE, NOTE_REDACTED)
    .replace(NOTE_PAREN_PHONE_RE, NOTE_REDACTED)
    .replace(NOTE_LABELED_ID_PHONE_RE, `$1${NOTE_REDACTED}`)
    .replace(NOTE_GROUPED_DIGITS_RE, (match) => {
      const digitCount = match.replace(/\D/g, '').length;
      return digitCount >= 9 && digitCount <= 12 ? NOTE_REDACTED : match;
    })
    .replace(NOTE_BARE_ID_RE, NOTE_REDACTED)
    .replace(NOTE_VN_PHONE_RE, NOTE_REDACTED)
    .replace(NOTE_DOB_RE, `$1${NOTE_REDACTED}`)
    .replace(NOTE_ADDRESS_RE, `$1${NOTE_REDACTED}`)
    .replace(NOTE_LABELED_NAME_RE, `$1${NOTE_REDACTED}`)
    .replace(NOTE_HONORIFIC_NAME_RE, `$1${NOTE_REDACTED}`)
    .replace(NOTE_VN_TITLE_FULLNAME_RE, NOTE_REDACTED)
    .replace(NOTE_VN_CAPS_FULLNAME_RE, NOTE_REDACTED);

  const orderedForbidden = [...forbidden]
    .map((v) => v.normalize('NFKC').replace(/\s+/g, ' ').trim())
    .filter((v) => v.length >= 2)
    .sort((a, b) => b.length - a.length);
  for (const term of orderedForbidden) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegexLiteral(term)}(?![\\p{L}\\p{N}])`, 'giu');
    cleaned = cleaned.replace(re, NOTE_REDACTED);
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, 500);
}

function isBulletLine(line: string): boolean {
  const firstChar = line[0];
  return firstChar === '-' || firstChar === '*' || firstChar === '+' || firstChar === '•';
}

function extractDescriptionCriteria(description: string | null): string[] {
  if (!description) return [];
  const extracted: string[] = [];
  const lines = description.split(/\r?\n/).map(collapseSpaces);
  const hasHeadings = lines.some(
    (line) =>
      line.length > 0 &&
      !isBulletLine(line) &&
      (REQ_HEADING_RE.test(line) || NON_REQ_HEADING_RE.test(line) || SECTION_HEADING_END_RE.test(line)),
  );
  let inReqSection = false;
  for (const line of lines) {
    if (!line) {
      inReqSection = false;
      continue;
    }
    if (!isBulletLine(line)) {
      if (REQ_HEADING_RE.test(line)) {
        inReqSection = true;
        const afterColon = line.split(':').slice(1).join(':').trim();
        if (afterColon) {
          for (const part of afterColon.split(/[,;/]/)) {
            const clean = part.trim();
            if (clean.length >= 2 && clean.length <= 50 && !MIN_YEARS_RE.test(clean)) {
              extracted.push(clean);
            }
          }
        }
        continue;
      }
      if (NON_REQ_HEADING_RE.test(line) || SECTION_HEADING_END_RE.test(line)) {
        inReqSection = false;
        continue;
      }
    }
    if (isBulletLine(line)) {
      const clean = line.slice(1).trim();
      if ((inReqSection || !hasHeadings) && clean.length >= 2 && clean.length <= 50 && !MIN_YEARS_RE.test(clean)) {
        extracted.push(clean);
      }
      continue;
    }
    if (inReqSection) {
      for (const part of line.split(/[,;/]/)) {
        const clean = part.trim();
        if (clean.length >= 2 && clean.length <= 50 && !MIN_YEARS_RE.test(clean)) {
          extracted.push(clean);
        }
      }
    }
  }
  return extracted;
}

export function extractMinYearsExperience(title: string, description: string | null): number | null {
  const normalizedDesc = description ? collapseSpaces(description) : '';
  const normalizedTitle = collapseSpaces(title);
  const fromDesc = normalizedDesc ? MIN_YEARS_RE.exec(normalizedDesc) : null;
  const match = fromDesc ?? MIN_YEARS_RE.exec(normalizedTitle);
  if (!match) return null;
  const parsed = Number.parseInt(match[1] ?? '', 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 40) return null;
  return parsed;
}

export interface EvaluateCandidateJdScreenParams {
  lang: 'vi' | 'en';
  openingTitle: string;
  openingRequiredSkills: readonly string[];
  openingDescription: string | null;
  openingMinYearsExperience?: number | null;
  budgetMinWage: string | null;
  budgetMaxWage: string | null;
  candidateYearsExperience: number | null;
  candidateMatchedSkills: readonly string[];
  candidateExpectedWage: string | null;
  candidateStage?: HrCandidateStage;
}

export interface DeterministicCandidateScreenResult {
  scorePct: string;
  matchedCriteria: string[];
  missingCriteria: string[];
  criteria: HrCandidateScreenCriterion[];
  experienceStatus: HrCandidateScreenExperienceStatus;
  minYearsRequired: number | null;
  wageComparison: HrWageComparison;
  ruleReasons: string[];
  summary: string;
  explanation: string;
  interviewFocusPrompts: string[];
}

export function evaluateCandidateJdScreen(
  params: EvaluateCandidateJdScreenParams,
): DeterministicCandidateScreenResult {
  const vi = params.lang === 'vi';
  const rawCriteria = [...params.openingRequiredSkills, ...extractDescriptionCriteria(params.openingDescription)];
  const dedupedCriteria: string[] = [];
  const seenCriteria = new Set<string>();
  for (const item of rawCriteria) {
    const clean = item.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const norm = normalizeToken(clean);
    if (!norm || seenCriteria.has(norm)) continue;
    seenCriteria.add(norm);
    dedupedCriteria.push(clean);
    if (dedupedCriteria.length >= MAX_JD_CRITERIA) break;
  }

  const candidateSkillsNorm = params.candidateMatchedSkills
    .map((s) => {
      const norm = normalizeToken(s);
      const wordList = tokenizeWords(norm);
      return { raw: s.trim(), norm, wordList, words: new Set(wordList) };
    })
    .filter((s) => s.norm.length > 0);
  const candidateSkillSet = new Set(candidateSkillsNorm.map((s) => s.norm));

  const criteria: HrCandidateScreenCriterion[] = [];
  const matchedCriteria: string[] = [];
  const missingCriteria: string[] = [];
  let earnedUnits = new Decimal(0);

  for (const criterion of dedupedCriteria) {
    const critNorm = normalizeToken(criterion);
    if (candidateSkillSet.has(critNorm)) {
      criteria.push({
        criterion,
        status: 'matched',
        evidence: vi ? 'Có trong kỹ năng phù hợp của ứng viên' : 'Present in candidate matched skills',
      });
      matchedCriteria.push(criterion);
      earnedUnits = earnedUnits.plus(1);
      continue;
    }
    const critWords = tokenizeWords(critNorm);
    const partialSkill =
      critWords.length > 0
        ? candidateSkillsNorm.find((s) => {
            if (hasContiguousWordPhrase(critWords, s.wordList) || hasContiguousWordPhrase(s.wordList, critWords)) {
              return true;
            }
            const meaningfulMatches = critWords.filter(
              (word) => s.words.has(word) && !GENERIC_SKILL_WORDS.has(foldSkillToken(word)),
            ).length;
            return meaningfulMatches > 0 && meaningfulMatches * 2 >= critWords.length;
          })
        : undefined;
    if (partialSkill) {
      criteria.push({
        criterion,
        status: 'partial',
        evidence: vi
          ? `Khớp một phần với kỹ năng "${partialSkill.raw}"`
          : `Partially matched with skill "${partialSkill.raw}"`,
      });
      earnedUnits = earnedUnits.plus('0.5');
      continue;
    }
    criteria.push({
      criterion,
      status: 'missing',
      evidence: vi ? 'Chưa thấy trong hồ sơ ứng viên' : 'Not yet recorded in candidate profile',
    });
    missingCriteria.push(criterion);
  }

  const minYearsRequired =
    params.openingMinYearsExperience !== undefined
      ? params.openingMinYearsExperience
      : extractMinYearsExperience(params.openingTitle, params.openingDescription);

  let experienceStatus: HrCandidateScreenExperienceStatus = 'not_specified';
  if (minYearsRequired !== null) {
    if (params.candidateYearsExperience === null) {
      experienceStatus = 'unknown';
    } else if (params.candidateYearsExperience < minYearsRequired) {
      experienceStatus = 'below';
    } else {
      experienceStatus = 'meets';
    }
  }

  let totalUnits = new Decimal(dedupedCriteria.length);
  if (minYearsRequired !== null) {
    totalUnits = totalUnits.plus(1);
    if (experienceStatus === 'meets') {
      earnedUnits = earnedUnits.plus(1);
    } else if (experienceStatus === 'below' && params.candidateYearsExperience !== null && params.candidateYearsExperience > 0) {
      earnedUnits = earnedUnits.plus('0.5');
    }
  }

  const scorePct = totalUnits.greaterThan(0)
    ? Decimal.min(100, Decimal.max(0, earnedUnits.mul(100).div(totalUnits))).toDecimalPlaces(1).toFixed(1)
    : '0.0';

  const stage: RecruitingStage = params.candidateStage ?? 'applied';
  const readiness = evaluateCandidateReadiness({
    stage,
    roleTitle: params.openingTitle,
    yearsExperience: params.candidateYearsExperience,
    skillsMatchedCount: matchedCriteria.length,
    skillsRequiredCount: dedupedCriteria.length,
    hasNotes: false,
    expectedWage: params.candidateExpectedWage,
    budgetMinWage: params.budgetMinWage,
    budgetMaxWage: params.budgetMaxWage,
  });

  const ruleReasons: string[] = [];
  if (dedupedCriteria.length > 0) {
    ruleReasons.push(
      vi
        ? `Khớp hoàn toàn ${matchedCriteria.length}/${dedupedCriteria.length} tiêu chí kỹ năng từ mô tả công việc.`
        : `Matched ${matchedCriteria.length}/${dedupedCriteria.length} skill criteria from the opening.`,
    );
  } else {
    ruleReasons.push(
      vi
        ? 'Vị trí chưa cấu hình danh sách kỹ năng bắt buộc cụ thể.'
        : 'Opening has no specific required skill criteria configured.',
    );
  }

  if (minYearsRequired !== null) {
    if (experienceStatus === 'meets') {
      ruleReasons.push(
        vi
          ? `Số năm kinh nghiệm (${params.candidateYearsExperience ?? 0} năm) đáp ứng mức tối thiểu (${minYearsRequired} năm).`
          : `Experience (${params.candidateYearsExperience ?? 0} years) meets the ${minYearsRequired}-year requirement.`,
      );
    } else if (experienceStatus === 'below') {
      ruleReasons.push(
        vi
          ? `Số năm kinh nghiệm (${params.candidateYearsExperience ?? 0} năm) thấp hơn mức tham chiếu (${minYearsRequired} năm).`
          : `Experience (${params.candidateYearsExperience ?? 0} years) is below the ${minYearsRequired}-year reference.`,
      );
    } else {
      ruleReasons.push(
        vi
          ? `Chưa có số năm kinh nghiệm để đối chiếu mức tham chiếu (${minYearsRequired} năm).`
          : `Years of experience not recorded to compare against ${minYearsRequired}-year reference.`,
      );
    }
  } else if (params.candidateYearsExperience !== null) {
    ruleReasons.push(
      vi
        ? `Hồ sơ ghi nhận ${params.candidateYearsExperience} năm kinh nghiệm.`
        : `Profile records ${params.candidateYearsExperience} years of experience.`,
    );
  }

  const wageLabels: Record<'vi' | 'en', Record<HrWageComparison, string>> = {
    vi: {
      within_budget: 'Mức lương kỳ vọng nằm trong khung ngân sách vị trí.',
      above_budget: 'Mức lương kỳ vọng cao hơn trần ngân sách vị trí.',
      below_budget: 'Mức lương kỳ vọng thấp hơn sàn ngân sách vị trí.',
      missing_expected_wage: 'Chưa ghi nhận mức lương kỳ vọng của ứng viên.',
      no_budget_range: 'Vị trí chưa đặt khung ngân sách lương.',
    },
    en: {
      within_budget: 'Expected wage fits within the opening budget range.',
      above_budget: 'Expected wage is above the opening budget ceiling.',
      below_budget: 'Expected wage is below the opening budget floor.',
      missing_expected_wage: 'Candidate expected wage has not been recorded.',
      no_budget_range: 'Opening has no salary budget range configured.',
    },
  };
  ruleReasons.push(wageLabels[params.lang][readiness.wageComparison]);

  const role = params.openingTitle.trim() || (vi ? 'Vị trí tuyển dụng' : 'Open role');
  const summary = vi
    ? `Ứng viên C1 đạt mức khớp tiêu chí xác định ${scorePct}% cho vị trí ${role} (${matchedCriteria.length}/${dedupedCriteria.length} tiêu chí khớp). Kết quả chỉ mang tính tham khảo; nhân sự tự quyết định.`
    : `Candidate C1 reached a ${scorePct}% deterministic criteria match for ${role} (${matchedCriteria.length}/${dedupedCriteria.length} matched). Advisory output only; human HR decides.`;

  const explanation = ruleReasons.join(' ');
  const interviewFocusPrompts = readiness.focusQuestions.slice(0, 4).map((q) => q[params.lang]);

  return {
    scorePct,
    matchedCriteria,
    missingCriteria,
    criteria,
    experienceStatus,
    minYearsRequired,
    wageComparison: readiness.wageComparison,
    ruleReasons,
    summary,
    explanation,
    interviewFocusPrompts,
  };
}

export interface HrRecruitingScreenSnapshot {
  candidateId: string;
  openingId: string | null;
  openingTitle: string;
  departmentName: string | null;
  aiStopped: boolean;
  deterministic: DeterministicCandidateScreenResult;
  notes: string[];
  forbidden: string[];
}

export const recruitingScreenRead = defineQuery({
  name: 'hr.recruiting.screen_read',
  input: zHrCandidateScreenAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  auditDetail: (input) => ({ lang: input.lang, include_notes: input.includeNotes ? 'true' : 'false' }),
  handler: async (ctx, input): Promise<HrRecruitingScreenSnapshot> => {
    const row = await ctx.trx
      .selectFrom('ludy_hr.candidate as c')
      .leftJoin('ludy_hr.job_opening as o', (join) =>
        join.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'),
      )
      .select([
        'c.id',
        'c.opening_id',
        'c.display_name',
        'c.email',
        'c.phone',
        'c.stage',
        'c.years_experience',
        'c.matched_skills',
        'c.expected_wage',
        'c.notes',
        'c.erased_at',
        'o.title as opening_title',
        'o.department_name as opening_department_name',
        'o.required_skills as opening_required_skills',
        'o.public_description as opening_description',
        'o.budget_min_wage as opening_budget_min_wage',
        'o.budget_max_wage as opening_budget_max_wage',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.id', '=', input.candidateId)
      .executeTakeFirst();

    if (!row) throw candidateNotFound();
    if (row.erased_at !== null) {
      throw new DomainError(
        'HR_CANDIDATE_ERASED',
        422,
        'Hồ sơ ứng viên này đã bị xóa dữ liệu cá nhân theo PDPL nên không thể sàng lọc',
      );
    }

    const forbiddenSet = new Set<string>();
    const addForbidden = (v: string | null | undefined) => {
      const trimmed = v?.trim();
      if (trimmed && trimmed.length >= 2) forbiddenSet.add(trimmed);
    };
    const displayName = row.display_name ?? '';
    addForbidden(displayName);
    const nameParts = displayName.trim().split(/\s+/).filter(Boolean);
    if (nameParts.length >= 3) {
      const given = nameParts.slice(1).join(' ');
      if (given.length >= 4) forbiddenSet.add(given);
    }
    addForbidden(row.email);
    addForbidden(row.phone);
    if (row.email) {
      const localPart = row.email.split('@')[0]?.trim();
      if (localPart && localPart.length >= 3) forbiddenSet.add(localPart);
    }

    const includeNotes = input.includeNotes === true;
    const openingTitle = row.opening_title ?? (input.lang === 'vi' ? 'Tuyển dụng nhân sự' : 'Open role');
    const deterministic = evaluateCandidateJdScreen({
      lang: input.lang,
      openingTitle,
      openingRequiredSkills: row.opening_required_skills ?? [],
      openingDescription: row.opening_description ?? null,
      budgetMinWage: row.opening_budget_min_wage ?? null,
      budgetMaxWage: row.opening_budget_max_wage ?? null,
      candidateYearsExperience: row.years_experience ?? null,
      candidateMatchedSkills: row.matched_skills ?? [],
      candidateExpectedWage: row.expected_wage ?? null,
      candidateStage: row.stage,
    });

    const aiStopped = await isHrAiStopped(ctx);
    const scrubbedNote = includeNotes && row.notes ? scrubCandidateNotesPii(row.notes, [...forbiddenSet]) : '';
    const notes = scrubbedNote !== '' ? [scrubbedNote] : [];

    return {
      candidateId: row.id,
      openingId: row.opening_id,
      openingTitle,
      departmentName: row.opening_department_name ?? null,
      aiStopped,
      deterministic,
      notes,
      forbidden: [...forbiddenSet],
    };
  },
});

export const recruitingScreenAudit = defineCommand({
  name: 'hr.recruiting.screen_audit',
  input: zHrCandidateScreenAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      candidateId: input.candidateId,
      criteriaCount: input.criteriaCount,
      scorePct: input.scorePct,
      include_notes: Boolean(input.includeNotes),
      aiReason: input.aiReason,
    });
    return { ok: true };
  },
});

export const hrRecruitingScreenQueries = [recruitingScreenRead];
export const hrRecruitingScreenCommands = [recruitingScreenAudit];
