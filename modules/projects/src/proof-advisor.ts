// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 38A Slice 3 (#12230): Read-only caller-RLS source query & deterministic engine
// for Metered @Vy (gm) Proof Feedback Consolidation & Change-List Proposal Advisor.
// Manager-only RBAC (assertCanManage), zero DB writes, bounded scans (target proof, up to 20
// revisions, up to 200 pins, up to 50 linked tasks), strips all PII (emails, phones, tax codes,
// bank numbers, URLs, UUIDs, personal/client author names) from every prompt-forwarded field
// before LLM handoff (retaining server-only raw titles strictly outside LLM prompts), and
// computes deterministic VI/EN feedback clusters, follow-up task proposals, verified flags,
// and client reply drafts (100% AI-off capable).
import { sql } from 'kysely';
import {
  PROJECT_PROOF_ADVISOR_CLUSTERS_MAX,
  PROJECT_PROOF_ADVISOR_HIGHLIGHTS_MAX,
  PROJECT_PROOF_ADVISOR_LINKED_TASKS_SCAN_MAX,
  PROJECT_PROOF_ADVISOR_PAGES_PER_GROUP_MAX,
  PROJECT_PROOF_ADVISOR_PINS_PER_GROUP_MAX,
  PROJECT_PROOF_ADVISOR_PINS_SCAN_MAX,
  PROJECT_PROOF_ADVISOR_PROPOSALS_MAX,
  PROJECT_PROOF_ADVISOR_REVISIONS_SCAN_MAX,
  zProjectProofAdvisorInput,
  zProjectProofApplyProposalInput,
  type ProjectProofAdvisorChangeKind,
  type ProjectProofAdvisorCluster,
  type ProjectProofAdvisorFlagCode,
  type ProjectProofAdvisorPriority,
  type ProjectProofAdvisorStats,
  type ProjectProofAdvisorTaskProposal,
  type ProjectProofApplyProposalResult,
  type ProjectProofDecision,
  type ProjectProofKind,
  type ProjectProofPinAuthorKind,
  type ProjectProofPinStatus,
  type ProjectProofStatus,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandDef,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { toDateString } from './expenses.ts';
import { allocateProjectTaskNumber } from './github.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import { READERS, WRITERS, assertCanManage, assertNotArchived, loadProject, userOf } from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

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
  /(?<![\p{L}\p{N}])(?:[Nn]gười\s+[Nn]hận|[Nn]guoi\s+[Nn]han|[Nn]gười\s+[Ll]iên\s+[Hh]ệ|[Nn]guoi\s+[Ll]ien\s+[Hh]e|[Ll]iên\s+[Hh]ệ|[Ll]ien\s+[Hh]e|[Nn]gười\s+[Gg]óp\s+[Ýý]|[Nn]guoi\s+[Gg]op\s+[Yy]|[Kk]hách\s+[Hh]àng|[Kk]hach\s+[Hh]ang|[Cc]ontact|[Aa]uthor|[Rr]eviewer|[Rr]ecipient|[Aa]ssignee)\s*[:-]\s*[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,3}/gu;
const HONORIFIC_PERSON_RE =
  /(?<![\p{L}\p{N}])(?:Mr\.?|Mrs\.?|Ms\.?|Dr\.?|Anh|Chị|Chi(?!\s+Ph[íi](?![\p{L}]))|Ông|Ong|Bà|Ba|anh|chị|chi(?!\s+ph[íi](?![\p{L}]))|ông|ong|bà|ba)\s+[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,3}/gu;
const VN_FULL_NAME_RE =
  /(?<![\p{L}\p{N}])(?:Nguyễn|Nguyen|Trần|Tran|Lê|Le|Phạm|Pham|Hoàng|Hoang|Huỳnh|Huynh|Phan|Vũ|Vu|Võ|Vo|Đặng|Dang|Bùi|Bui|Đỗ|Do|Hồ|Ho|Ngô|Ngo|Dương|Duong|Lý|Ly)\s+[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,2}(?![\p{L}\p{N}])/gu;

const SCOPE_CHANGE_PATTERNS = [
  /\b(?:scope\s+change|out\s+of\s+scope|new\s+feature|additional\s+feature|new\s+section|extra\s+page|new\s+screen|redesign|add\s+module|add\s+page|change\s+order|extra\s+deliverable)\b/i,
  /(?<![\p{L}\p{N}])(?:phát\s+sinh|phat\s+sinh|ngoài\s+phạm\s+vi|ngoai\s+pham\s+vi|thêm\s+(?:hạng\s+mục|màn\s+hình|trang|phần|tính\s+năng|bố\s+cục)|them\s+(?:hang\s+muc|man\s+hinh|trang|phan|tinh\s+nang|bo\s+cuc)|bổ\s+sung\s+(?:tính\s+năng|hạng\s+mục|trang|phần)|bo\s+sung\s+(?:tinh\s+nang|hang\s+muc|trang|phan)|đổi\s+(?:toàn\s+bộ|phương\s+án|thiết\s+kế\s+mới)|doi\s+(?:toan\s+bo|phuong\s+an|thiet\s+ke\s+moi)|phụ\s+lục|phu\s+luc)(?![\p{L}\p{N}])/iu,
];

const CLARIFICATION_PATTERNS = [
  /\?/,
  /\b(?:clarify|clarification|confirm|question|please\s+check|is\s+this|should\s+we)\b/i,
  /(?<![\p{L}\p{N}])(?:làm\s+rõ|lam\s+ro|xác\s+nhận|xac\s+nhan|cho\s+hỏi|cho\s+hoi|có\s+đúng\s+không|co\s+dung\s+khong|kiểm\s+tra\s+giúp|kiem\s+tra\s+giup)(?![\p{L}\p{N}])/iu,
];

const MINOR_FIX_PATTERNS = [
  /\b(?:typo|spelling|font|color|colour|align|alignment|spacing|padding|margin|size|minor|tweak|contrast|border|icon|logo|whitespace)\b/i,
  /(?<![\p{L}\p{N}])(?:chính\s+tả|chinh\s+ta|lỗi\s+chữ|loi\s+chu|phông\s+chữ|phong\s+chu|cỡ\s+chữ|co\s+chu|màu\s+sắc|mau\s+sac|căn\s+lề|can\s+le|khoảng\s+cách|khoang\s+cach|lệch|lech|nhỏ|nho|viền|vien|biểu\s+tượng|bieu\s+tuong)(?![\p{L}\p{N}])/iu,
];

const EN_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'under', 'check',
  'project', 'proof', 'revision', 'pin', 'comment', 'feedback', 'please', 'need', 'needs',
  'not', 'are', 'was', 'were', 'has', 'have', 'had', 'does', 'did', 'but', 'all', 'any',
  'our', 'your', 'its', 'can', 'may', 'will', 'should', 'would', 'could', 'also', 'other',
  'here', 'there', 'page', 'make', 'update', 'change', 'fix', 'item', 'section', 'part',
]);

const VI_STOP_WORDS = new Set([
  'cua', 'cho', 'voi', 'tai', 'cac', 'mot', 'nay', 'khong', 'chua', 'duoc', 'dang',
  'can', 'phai', 'tren', 'duoi', 'trong', 'theo', 'cung', 'hoac', 'neu', 'nhung', 'nguoi',
  'ban', 'duyet', 'ghim', 'gop', 'trang', 'phien', 'sua', 'chinh', 'cap', 'nhat', 'giup',
  'xem', 'lai', 'phan', 'muc', 'du', 'an', 'thi', 'va', 'bi', 'co', 'la', 'tu', 've',
  'da', 'se', 'de', 'vi', 'nho', 'hon', 'them', 'bot', 'lai',
]);

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return value.slice(0, end);
}

export function stripProofAdvisorPii(
  raw: string | null | undefined,
  maxLen: number,
  extraRedactTokens?: readonly string[],
): string {
  if (!raw) return '';
  let text = raw
    .normalize('NFC')
    .replace(STEALTH_RE, '')
    .replace(EM_EN_DASH_RE, '-')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';

  text = text
    .replace(EMAIL_RE, '[redacted-email]')
    .replace(OBFUSCATED_EMAIL_RE, '[redacted-email]')
    .replace(URL_RE, '[redacted-url]')
    .replace(UUID_RE, '[redacted-id]')
    .replace(TAX_CODE_CONTEXT_RE, '[redacted-tax]')
    .replace(TAX_CODE_BRANCH_RE, '[redacted-tax]')
    .replace(BANK_CONTEXT_RE, '[redacted-bank]')
    .replace(VN_PHONE_RE, '[redacted-phone]')
    .replace(INTL_PHONE_RE, '[redacted-phone]')
    .replace(STANDALONE_LEADING_ZERO_TAX_RE, '[redacted-tax]')
    .replace(PERSON_LABEL_RE, '[redacted-name]')
    .replace(HONORIFIC_PERSON_RE, '[redacted-name]')
    .replace(VN_FULL_NAME_RE, '[redacted-name]');

  if (extraRedactTokens && extraRedactTokens.length > 0) {
    const sorted = [...new Set(extraRedactTokens.map((t) => t.trim()).filter((t) => t.length >= 3))]
      .sort((a, b) => b.length - a.length);
    for (const token of sorted) {
      const flags = !/[\s@./:]/.test(token) ? 'gu' : 'giu';
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(token)}(?![\\p{L}\\p{N}])`, flags);
      text = text.replace(re, '[redacted-name]');
    }
  }

  text = text.replace(/\s+/g, ' ').trim();
  return sliceUtf16Safe(text, maxLen);
}

function foldVietnamese(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function tokenizeTopic(raw: string): Set<string> {
  const folded = foldVietnamese(raw).replace(/\[redacted-[a-z]+\]/g, ' ');
  const tokens = folded.split(/[^a-z0-9]+/);
  const result = new Set<string>();
  for (const token of tokens) {
    if (token.length < 3) continue;
    if (/^\d+$/.test(token)) continue;
    if (EN_STOP_WORDS.has(token) || VI_STOP_WORDS.has(token)) continue;
    result.add(token);
  }
  return result;
}

function overlapCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let hits = 0;
  for (const token of a) {
    if (b.has(token)) hits += 1;
  }
  return hits;
}

function classifyPinChangeKind(body: string): ProjectProofAdvisorChangeKind {
  for (const pattern of SCOPE_CHANGE_PATTERNS) {
    if (pattern.test(body)) return 'scope_change';
  }
  for (const pattern of CLARIFICATION_PATTERNS) {
    if (pattern.test(body)) return 'clarification';
  }
  for (const pattern of MINOR_FIX_PATTERNS) {
    if (pattern.test(body)) return 'minor_fix';
  }
  return 'revision_request';
}

function priorityRank(priority: ProjectProofAdvisorPriority): number {
  if (priority === 'high') return 3;
  if (priority === 'medium') return 2;
  return 1;
}

function changeKindPriority(
  kind: ProjectProofAdvisorChangeKind,
  openCount: number,
  hasTainted: boolean,
): ProjectProofAdvisorPriority {
  if (openCount === 0) return 'low';
  if (kind === 'scope_change') return 'high';
  if (kind === 'revision_request') return hasTainted || openCount >= 2 ? 'high' : 'medium';
  if (kind === 'clarification') return hasTainted ? 'medium' : 'low';
  return openCount >= 3 ? 'medium' : 'low';
}

function vietnamTodayIso(): string {
  const now = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return `${String(now.getUTCFullYear()).padStart(4, '0')}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
}

export interface ProjectProofAdvisorRevisionSource {
  id: string;
  revisionNo: number;
  filename: string;
  pageCount: number;
  notes: string | null;
  createdOn: string;
}

export interface ProjectProofAdvisorPinSource {
  id: string;
  revisionId: string;
  revisionNo: number;
  pinNo: number;
  pageNo: number;
  body: string;
  authorKind: ProjectProofPinAuthorKind;
  status: ProjectProofPinStatus;
  tainted: boolean;
  linkedTaskId: string | null;
  changeKind: ProjectProofAdvisorChangeKind;
}

export interface ProjectProofAdvisorLinkedTaskSource {
  id: string;
  title: string;
  status: string;
  priority: string;
}

export interface ProjectProofAdvisorProofSource {
  id: string;
  code: string;
  title: string;
  description: string | null;
  deliverableKind: ProjectProofKind;
  status: ProjectProofStatus;
  portalVisible: boolean;
  currentRevisionNo: number;
  decision: ProjectProofDecision | null;
  decisionNote: string | null;
  tainted: boolean;
}

export interface ProjectProofAdvisorSource {
  projectId: string;
  projectName: string;
  asOfDate: string;
  locale: 'vi' | 'en';
  proof: ProjectProofAdvisorProofSource;
  // Server-only unredacted proof title for UI header display, strictly outside LLM prompt.
  displayProofTitle: string;
  revisions: ProjectProofAdvisorRevisionSource[];
  pins: ProjectProofAdvisorPinSource[];
  linkedTasks: ProjectProofAdvisorLinkedTaskSource[];
  stats: ProjectProofAdvisorStats;
  verifiedFlagCodes: ProjectProofAdvisorFlagCode[];
  deterministicSummary: string;
  deterministicClusters: ProjectProofAdvisorCluster[];
  deterministicTaskProposals: ProjectProofAdvisorTaskProposal[];
  deterministicClientReplyDraft: string;
  deterministicHighlights: string[];
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface RawProofRow {
  id: string;
  code: string;
  title: string;
  description: string | null;
  deliverable_kind: ProjectProofKind;
  status: ProjectProofStatus;
  portal_visible: boolean;
  current_revision_no: number;
  decision: ProjectProofDecision | null;
  decision_note: string | null;
  decided_by_user_id: string | null;
  decided_by_name: string | null;
  tainted: boolean;
  created_by: string | null;
}

interface RawRevisionRow {
  id: string;
  revision_no: number;
  filename: string;
  page_count: number;
  notes: string | null;
  uploaded_by: string | null;
  created_at: Date | string;
}

interface RawPinRow {
  id: string;
  revision_id: string;
  revision_no: number;
  pin_no: number;
  page_no: number;
  body: string;
  author_kind: ProjectProofPinAuthorKind;
  author_name: string;
  status: ProjectProofPinStatus;
  resolved_by: string | null;
  linked_task_id: string | null;
  tainted: boolean;
  created_by: string | null;
}

interface RawLinkedTaskRow {
  id: string;
  title: string;
  status: string;
  priority: string;
}

interface PinClusterBucket {
  changeKind: ProjectProofAdvisorChangeKind;
  tokens: Set<string>;
  pins: ProjectProofAdvisorPinSource[];
  pageNos: Set<number>;
}

function changeKindLabel(kind: ProjectProofAdvisorChangeKind, locale: 'vi' | 'en'): string {
  if (locale === 'en') {
    switch (kind) {
      case 'scope_change':
        return 'Scope change review';
      case 'revision_request':
        return 'Revision update';
      case 'minor_fix':
        return 'Minor layout/copy fix';
      case 'clarification':
        return 'Clarification check';
    }
  }
  switch (kind) {
    case 'scope_change':
      return 'Rà soát thay đổi phạm vi';
    case 'revision_request':
      return 'Chỉnh sửa nội dung bàn giao';
    case 'minor_fix':
      return 'Tinh chỉnh nhỏ trình bày';
    case 'clarification':
      return 'Làm rõ phản hồi';
  }
}

function formatPagesLabel(pageNos: readonly number[], locale: 'vi' | 'en'): string {
  const sorted = [...pageNos].sort((a, b) => a - b);
  if (sorted.length === 1) {
    return locale === 'en' ? `Page ${sorted[0]}` : `Trang ${sorted[0]}`;
  }
  const joined = sorted.slice(0, 4).join(', ');
  return locale === 'en' ? `Pages ${joined}` : `Trang ${joined}`;
}

function formatPinRef(
  pin: { revisionNo: number; pinNo: number },
  multiRevision: boolean,
): string {
  return multiRevision ? `v${pin.revisionNo} #${pin.pinNo}` : `#${pin.pinNo}`;
}

function formatPinRefsShort(
  pins: readonly { revisionNo: number; pinNo: number }[],
  multiRevision: boolean,
): string {
  return pins
    .slice(0, 5)
    .map((p) => formatPinRef(p, multiRevision))
    .join(', ');
}

function buildDeterministicClustersAndProposals(args: {
  locale: 'vi' | 'en';
  proofCode: string;
  pins: readonly ProjectProofAdvisorPinSource[];
}): {
  clusters: ProjectProofAdvisorCluster[];
  proposals: ProjectProofAdvisorTaskProposal[];
  omittedOpenPinCount: number;
} {
  const { locale, proofCode, pins } = args;
  if (pins.length === 0) {
    return { clusters: [], proposals: [], omittedOpenPinCount: 0 };
  }

  const buckets: PinClusterBucket[] = [];
  for (const pin of pins) {
    const tokens = tokenizeTopic(pin.body);
    let matched: PinClusterBucket | null = null;
    let bestScore = 0;

    for (const bucket of buckets) {
      if (bucket.pins.length >= PROJECT_PROOF_ADVISOR_PINS_PER_GROUP_MAX) continue;
      if (bucket.changeKind !== pin.changeKind) continue;
      const samePage = bucket.pageNos.has(pin.pageNo);
      const shared = overlapCount(tokens, bucket.tokens);
      // Merge pins on the same page with the same change kind, or across pages when >= 2 keywords overlap.
      if (samePage) {
        const score = shared + 2;
        if (score > bestScore) {
          bestScore = score;
          matched = bucket;
        }
      } else if (shared >= 2 && bucket.pageNos.size < PROJECT_PROOF_ADVISOR_PAGES_PER_GROUP_MAX) {
        const score = shared;
        if (score > bestScore) {
          bestScore = score;
          matched = bucket;
        }
      }
    }

    if (matched) {
      matched.pins.push(pin);
      matched.pageNos.add(pin.pageNo);
      for (const token of tokens) matched.tokens.add(token);
    } else {
      buckets.push({
        changeKind: pin.changeKind,
        tokens: new Set(tokens),
        pins: [pin],
        pageNos: new Set([pin.pageNo]),
      });
    }
  }

  const sortedBuckets = [...buckets].sort((a, b) => {
    const aOpen = a.pins.filter((p) => p.status === 'open').length;
    const bOpen = b.pins.filter((p) => p.status === 'open').length;
    if ((bOpen > 0 ? 1 : 0) !== (aOpen > 0 ? 1 : 0)) return bOpen > 0 ? 1 : -1;
    const aPrio = priorityRank(
      changeKindPriority(a.changeKind, aOpen, a.pins.some((p) => p.tainted || p.authorKind === 'client')),
    );
    const bPrio = priorityRank(
      changeKindPriority(b.changeKind, bOpen, b.pins.some((p) => p.tainted || p.authorKind === 'client')),
    );
    if (bPrio !== aPrio) return bPrio - aPrio;
    if (bOpen !== aOpen) return bOpen - aOpen;
    const aMinPage = Math.min(...a.pageNos);
    const bMinPage = Math.min(...b.pageNos);
    if (aMinPage !== bMinPage) return aMinPage - bMinPage;
    return (a.pins[0]?.pinNo ?? 0) - (b.pins[0]?.pinNo ?? 0);
  });

  const keptBuckets = sortedBuckets.slice(0, PROJECT_PROOF_ADVISOR_CLUSTERS_MAX);
  const overflowBuckets = sortedBuckets.slice(PROJECT_PROOF_ADVISOR_CLUSTERS_MAX);
  let omittedOpenPinCount = 0;

  if (overflowBuckets.length > 0 && keptBuckets.length > 0) {
    const overflowPins = overflowBuckets
      .flatMap((b) => b.pins)
      .sort((a, b) => {
        if ((a.status === 'open' ? 0 : 1) !== (b.status === 'open' ? 0 : 1)) {
          return a.status === 'open' ? -1 : 1;
        }
        return a.pageNo - b.pageNo || a.pinNo - b.pinNo;
      });

    for (const pin of overflowPins) {
      let target: PinClusterBucket | null = null;
      for (const candidate of keptBuckets) {
        if (candidate.pins.length >= PROJECT_PROOF_ADVISOR_PINS_PER_GROUP_MAX) continue;
        if (candidate.changeKind !== pin.changeKind) continue;
        if (!target || candidate.pins.length < target.pins.length) {
          target = candidate;
        }
      }
      if (!target) {
        for (const candidate of keptBuckets) {
          if (candidate.pins.length >= PROJECT_PROOF_ADVISOR_PINS_PER_GROUP_MAX) continue;
          if (!target || candidate.pins.length < target.pins.length) {
            target = candidate;
          }
        }
      }
      if (target) {
        target.pins.push(pin);
        target.pageNos.add(pin.pageNo);
      } else if (pin.status === 'open') {
        omittedOpenPinCount += 1;
      }
    }
  }

  const clusters: ProjectProofAdvisorCluster[] = [];
  const proposals: ProjectProofAdvisorTaskProposal[] = [];

  for (const bucket of keptBuckets) {
    const idx = clusters.length + 1;
    const orderedPins = [...bucket.pins].sort(
      (a, b) => a.revisionNo - b.revisionNo || a.pinNo - b.pinNo,
    );
    const openPins = orderedPins.filter((p) => p.status === 'open');
    const resolvedPinCount = orderedPins.length - openPins.length;
    const hasTaintedClientPin = orderedPins.some((p) => p.tainted || p.authorKind === 'client');
    const pageNos = [...bucket.pageNos].sort((a, b) => a - b).slice(0, PROJECT_PROOF_ADVISOR_PAGES_PER_GROUP_MAX);
    const pinIds = orderedPins.map((p) => p.id);
    const pinNos = orderedPins.map((p) => p.pinNo);
    const clusterMultiRev = new Set(orderedPins.map((p) => p.revisionNo)).size > 1;
    const priority = changeKindPriority(bucket.changeKind, openPins.length, hasTaintedClientPin);
    const pageLabel = formatPagesLabel(pageNos, locale);
    const kindLabel = changeKindLabel(bucket.changeKind, locale);
    const pinShort = formatPinRefsShort(orderedPins, clusterMultiRev);
    const leadSnippet = sliceUtf16Safe((openPins[0] ?? orderedPins[0])?.body ?? kindLabel, 90);

    const title = sliceUtf16Safe(`${pageLabel}: ${kindLabel} (${pinShort})`, 160);
    const summary = sliceUtf16Safe(
      locale === 'en'
        ? `${orderedPins.length} pin(s) (${openPins.length} open, ${resolvedPinCount} resolved) on ${pageLabel}: ${leadSnippet}${hasTaintedClientPin ? ' Includes external client feedback.' : ''}`
        : `${orderedPins.length} ghim (${openPins.length} đang mở, ${resolvedPinCount} đã xử lý) tại ${pageLabel}: ${leadSnippet}${hasTaintedClientPin ? ' Có góp ý từ khách hàng bên ngoài.' : ''}`,
      360,
    );

    clusters.push({
      id: `cluster-${idx}`,
      title,
      summary,
      changeKind: bucket.changeKind,
      priority,
      pageNos,
      pinIds,
      pinNos,
      openPinCount: openPins.length,
      resolvedPinCount,
      hasTaintedClientPin,
    });

    if (openPins.length > 0 && proposals.length < PROJECT_PROOF_ADVISOR_PROPOSALS_MAX) {
      const pIdx = proposals.length + 1;
      const openPinIds = openPins.map((p) => p.id);
      const openPinNos = openPins.map((p) => p.pinNo);
      const unlinkedPinIds = openPins.filter((p) => p.linkedTaskId === null).map((p) => p.id);
      const openMultiRev = new Set(openPins.map((p) => p.revisionNo)).size > 1;
      const openPageNos = [...new Set(openPins.map((p) => p.pageNo))]
        .sort((a, b) => a - b)
        .slice(0, PROJECT_PROOF_ADVISOR_PAGES_PER_GROUP_MAX);
      const openPageLabel = formatPagesLabel(openPageNos, locale);
      const openPinShort = formatPinRefsShort(openPins, openMultiRev);
      const openHasTainted = openPins.some((p) => p.tainted || p.authorKind === 'client');
      const taskTitle = sliceUtf16Safe(
        `[${proofCode}] ${openPageLabel} (${openPinShort}): ${sliceUtf16Safe(openPins[0]?.body ?? kindLabel, 100)}`,
        200,
      );
      const bulletPreview = openPins
        .slice(0, 4)
        .map((p) => `Pin ${formatPinRef(p, openMultiRev)} (P${p.pageNo}): ${sliceUtf16Safe(p.body, 110)}`)
        .join('; ');
      const taskDesc = sliceUtf16Safe(
        locale === 'en'
          ? `Follow-up for proof ${proofCode} on ${openPageLabel} (${openPinShort}). ${bulletPreview}${bucket.changeKind === 'scope_change' ? ' Verify scope impact with manager before executing.' : ''}`
          : `Công việc xử lý bản duyệt ${proofCode} tại ${openPageLabel} (${openPinShort}). ${bulletPreview}${bucket.changeKind === 'scope_change' ? ' Cần quản lý xác nhận phạm vi phát sinh trước khi thực hiện.' : ''}`,
        600,
      );
      const rationale = sliceUtf16Safe(
        locale === 'en'
          ? bucket.changeKind === 'scope_change'
            ? `Open feedback (${openPinShort}) signals potential scope change and needs manager confirmation.`
            : `${openPins.length} open pin(s) (${openPinShort}) consolidated into 1 trackable follow-up task.`
          : bucket.changeKind === 'scope_change'
            ? `Ghim đang mở (${openPinShort}) có dấu hiệu thay đổi phạm vi, cần quản lý xác nhận trước khi thực hiện.`
            : `Gộp ${openPins.length} ghim đang mở (${openPinShort}) thành 1 công việc theo dõi xử lý.`,
        260,
      );

      proposals.push({
        id: `proposal-${pIdx}`,
        title: taskTitle,
        description: taskDesc,
        changeKind: bucket.changeKind,
        priority,
        pinIds: openPinIds,
        pinNos: openPinNos,
        unlinkedPinIds,
        pageNos: openPageNos,
        hasTaintedClientPin: openHasTainted,
        rationale,
      });
    }
  }

  return { clusters, proposals, omittedOpenPinCount };
}

function buildDeterministicSummary(args: {
  locale: 'vi' | 'en';
  proofCode: string;
  stats: ProjectProofAdvisorStats;
  clusterCount: number;
  hasScopeChange: boolean;
  omittedOpenPinCount: number;
}): string {
  const { locale, proofCode, stats, clusterCount, hasScopeChange, omittedOpenPinCount } = args;
  const coveredOpenPinCount = Math.max(0, stats.openPinCount - omittedOpenPinCount);
  if (stats.totalPinCount === 0) {
    return locale === 'en'
      ? `Proof ${proofCode} currently has 0 markup pins across ${stats.revisionCount} revision(s).`
      : `Bản duyệt ${proofCode} hiện chưa có ghim góp ý nào trên ${stats.revisionCount} phiên bản.`;
  }
  if (stats.openPinCount === 0) {
    return locale === 'en'
      ? `Proof ${proofCode} has ${stats.resolvedPinCount} resolved pin(s) and 0 open pins across ${stats.revisionCount} revision(s), ready for manager sign-off review.`
      : `Bản duyệt ${proofCode} đã xử lý ${stats.resolvedPinCount} ghim và còn 0 ghim mở trên ${stats.revisionCount} phiên bản, sẵn sàng rà soát duyệt.`;
  }
  const omittedNote =
    omittedOpenPinCount > 0
      ? locale === 'en'
        ? ` (${omittedOpenPinCount} additional open pin(s) exceed group caps)`
        : ` (còn ${omittedOpenPinCount} ghim mở vượt giới hạn nhóm)`
      : '';
  const scopeNote = hasScopeChange
    ? locale === 'en'
      ? ' Potential scope-change items require manager confirmation.'
      : ' Có hạng mục dấu hiệu phát sinh cần quản lý xác nhận.'
    : '';
  return sliceUtf16Safe(
    locale === 'en'
      ? `Consolidated ${coveredOpenPinCount} open pin(s) and ${stats.resolvedPinCount} resolved pin(s) on ${proofCode} into ${clusterCount} topic group(s) (${stats.unlinkedOpenPinCount} unlinked open pin(s))${omittedNote}.${scopeNote}`
      : `Đã gom ${coveredOpenPinCount} ghim đang mở và ${stats.resolvedPinCount} ghim đã xử lý trên ${proofCode} thành ${clusterCount} nhóm nội dung (${stats.unlinkedOpenPinCount} ghim mở chưa gắn công việc)${omittedNote}.${scopeNote}`,
    500,
  );
}

function buildDeterministicClientReply(args: {
  locale: 'vi' | 'en';
  proofCode: string;
  stats: ProjectProofAdvisorStats;
  clusterCount: number;
  hasScopeChange: boolean;
  omittedOpenPinCount: number;
}): string {
  const { locale, proofCode, stats, clusterCount, hasScopeChange, omittedOpenPinCount } = args;
  const coveredOpenPinCount = Math.max(0, stats.openPinCount - omittedOpenPinCount);
  if (locale === 'en') {
    if (stats.totalPinCount === 0) {
      return sliceUtf16Safe(
        `Proof ${proofCode} is ready for your review. No markup comments have been recorded yet. Please share any feedback directly on the proof or confirm your sign-off when ready.`,
        1200,
      );
    }
    if (stats.openPinCount === 0) {
      return sliceUtf16Safe(
        `Thank you for reviewing proof ${proofCode}. All ${stats.resolvedPinCount} recorded markup point(s) have been addressed. Please review the latest revision and confirm your sign-off when ready.`,
        1200,
      );
    }
    const scopeLine = hasScopeChange
      ? ' A few items appear to extend beyond the current agreed scope; we will confirm scope and schedule adjustments with you before proceeding on those items.'
      : '';
    return sliceUtf16Safe(
      `Thank you for your feedback on proof ${proofCode}. We have reviewed and grouped ${coveredOpenPinCount} open comment(s) into ${clusterCount} focus area(s) for our team to update in the next revision.${scopeLine} We will notify you as soon as the updated revision is ready for review.`,
      1200,
    );
  }
  if (stats.totalPinCount === 0) {
    return sliceUtf16Safe(
      `Bản duyệt ${proofCode} đã sẵn sàng để Quý khách kiểm tra. Hiện chưa có điểm góp ý nào được ghi nhận. Kính mời Quý khách để lại góp ý trực tiếp trên bản duyệt hoặc xác nhận phê duyệt khi phù hợp.`,
      1200,
    );
  }
  if (stats.openPinCount === 0) {
    return sliceUtf16Safe(
      `Cảm ơn Quý khách đã rà soát bản duyệt ${proofCode}. Toàn bộ ${stats.resolvedPinCount} điểm góp ý đã được đội ngũ xử lý. Kính mời Quý khách xem phiên bản mới nhất và xác nhận phê duyệt khi phù hợp.`,
      1200,
    );
  }
  const scopeLine = hasScopeChange
    ? ' Một số yêu cầu có dấu hiệu mở rộng ngoài phạm vi hiện tại; đội ngũ sẽ trao đổi xác nhận phạm vi và tiến độ với Quý khách trước khi triển khai.'
    : '';
  return sliceUtf16Safe(
    `Cảm ơn Quý khách đã gửi góp ý cho bản duyệt ${proofCode}. Đội ngũ đã tổng hợp ${coveredOpenPinCount} điểm cần chỉnh sửa thành ${clusterCount} nhóm nội dung để cập nhật ở phiên bản tiếp theo.${scopeLine} Chúng tôi sẽ gửi lại phiên bản hoàn thiện để Quý khách kiểm tra trong thời gian sớm nhất.`,
    1200,
  );
}

function buildDeterministicHighlights(args: {
  locale: 'vi' | 'en';
  proofCode: string;
  stats: ProjectProofAdvisorStats;
  flags: readonly ProjectProofAdvisorFlagCode[];
  proposalCount: number;
  omittedOpenPinCount: number;
}): string[] {
  const { locale, proofCode, stats, flags, proposalCount, omittedOpenPinCount } = args;
  const out: string[] = [];
  if (locale === 'en') {
    out.push(
      `Proof ${proofCode}: ${stats.openPinCount} open / ${stats.totalPinCount} total pin(s) across ${stats.revisionCount} revision(s).`,
    );
    if (omittedOpenPinCount > 0) {
      out.push(
        `${omittedOpenPinCount} additional open pin(s) exceeded per-group display limits; review remaining pins directly on the proof.`,
      );
    }
    if (stats.clientTaintedPinCount > 0) {
      out.push(
        `${stats.clientTaintedPinCount} external client pin(s) are marked as untrusted input and require manager review.`,
      );
    }
    if (stats.unlinkedOpenPinCount > 0) {
      out.push(
        `${stats.unlinkedOpenPinCount} open pin(s) have no linked task yet; ${proposalCount} follow-up proposal(s) ready for confirmation.`,
      );
    }
    if (flags.includes('SCOPE_CHANGE_SIGNAL')) {
      out.push('Scope-change keywords detected in open markup; verify change-order impact before execution.');
    }
    if (flags.includes('CHANGES_REQUESTED')) {
      out.push('Proof status is Changes Requested; publish a new revision after completing approved follow-ups.');
    }
  } else {
    out.push(
      `Bản duyệt ${proofCode}: ${stats.openPinCount} ghim đang mở / ${stats.totalPinCount} tổng ghim trên ${stats.revisionCount} phiên bản.`,
    );
    if (omittedOpenPinCount > 0) {
      out.push(
        `Còn ${omittedOpenPinCount} ghim mở vượt giới hạn nhóm hiển thị; vui lòng kiểm tra trực tiếp trên bản duyệt.`,
      );
    }
    if (stats.clientTaintedPinCount > 0) {
      out.push(
        `Có ${stats.clientTaintedPinCount} ghim góp ý từ khách hàng bên ngoài, được gắn nhãn dữ liệu cần quản lý kiểm duyệt.`,
      );
    }
    if (stats.unlinkedOpenPinCount > 0) {
      out.push(
        `Còn ${stats.unlinkedOpenPinCount} ghim mở chưa liên kết công việc; đã đề xuất ${proposalCount} công việc chờ xác nhận.`,
      );
    }
    if (flags.includes('SCOPE_CHANGE_SIGNAL')) {
      out.push('Phát hiện tín hiệu thay đổi phạm vi trong góp ý mở; cần xác nhận phụ lục trước khi triển khai.');
    }
    if (flags.includes('CHANGES_REQUESTED')) {
      out.push('Bản duyệt đang ở trạng thái Yêu cầu chỉnh sửa; cần tải phiên bản mới sau khi hoàn tất công việc.');
    }
  }
  return out.slice(0, PROJECT_PROOF_ADVISOR_HIGHLIGHTS_MAX);
}

export const projectProofAdvisorSource = defineQuery({
  name: 'projects.proof.advisor_source',
  input: zProjectProofAdvisorInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectProofAdvisorSource> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const locale: 'vi' | 'en' = input.locale ?? 'vi';
    const asOfDate = vietnamTodayIso();

    const proofRow = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select([
        'id',
        'code',
        'title',
        'description',
        'deliverable_kind',
        'status',
        'portal_visible',
        'current_revision_no',
        'decision',
        'decision_note',
        'decided_by_user_id',
        'decided_by_name',
        'tainted',
        'created_by',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.proofId)
      .executeTakeFirst()) as RawProofRow | undefined;

    if (!proofRow) {
      throw new DomainError(
        'PROJECT_PROOF_NOT_FOUND',
        404,
        'Không tìm thấy bản duyệt bàn giao này trong dự án',
      );
    }

    if (input.revisionId) {
      const targetRev = await ctx.trx
        .selectFrom('ludy_projects.project_deliverable_proof_revision')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('proof_id', '=', proofRow.id)
        .where('id', '=', input.revisionId)
        .executeTakeFirst();
      if (!targetRev) {
        throw new DomainError(
          'PROJECT_PROOF_REVISION_NOT_FOUND',
          404,
          'Không tìm thấy phiên bản tệp của bản duyệt này',
        );
      }
    }

    const [revisionRows, totalRevisionCount, pinRows, aiAccess, aiMeta] = await Promise.all([
      (async () => {
        let q = ctx.trx
          .selectFrom('ludy_projects.project_deliverable_proof_revision')
          .select(['id', 'revision_no', 'filename', 'page_count', 'notes', 'uploaded_by', 'created_at'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('proof_id', '=', proofRow.id);
        if (input.revisionId) {
          q = q.where('id', '=', input.revisionId);
        }
        return (await q
          .orderBy('revision_no', 'desc')
          .limit(PROJECT_PROOF_ADVISOR_REVISIONS_SCAN_MAX)
          .execute()) as RawRevisionRow[];
      })(),
      (async () => {
        let q = ctx.trx
          .selectFrom('ludy_projects.project_deliverable_proof_revision')
          .select(sql<string>`count(*)::text`.as('cnt'))
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('proof_id', '=', proofRow.id);
        if (input.revisionId) {
          q = q.where('id', '=', input.revisionId);
        }
        const row = await q.executeTakeFirst();
        return Number(row?.cnt ?? 0);
      })(),
      (async () => {
        let q = ctx.trx
          .selectFrom('ludy_projects.project_deliverable_proof_pin as p')
          .innerJoin('ludy_projects.project_deliverable_proof_revision as r', (join) =>
            join
              .onRef('r.org_id', '=', 'p.org_id')
              .onRef('r.project_id', '=', 'p.project_id')
              .onRef('r.proof_id', '=', 'p.proof_id')
              .onRef('r.id', '=', 'p.revision_id'),
          )
          .select([
            'p.id as id',
            'p.revision_id as revision_id',
            'r.revision_no as revision_no',
            'p.pin_no as pin_no',
            'p.page_no as page_no',
            'p.body as body',
            'p.author_kind as author_kind',
            'p.author_name as author_name',
            'p.status as status',
            'p.resolved_by as resolved_by',
            'p.linked_task_id as linked_task_id',
            'p.tainted as tainted',
            'p.created_by as created_by',
          ])
          .where('p.org_id', '=', ctx.orgId)
          .where('p.project_id', '=', project.id)
          .where('p.proof_id', '=', proofRow.id);
        if (input.revisionId) {
          q = q.where('p.revision_id', '=', input.revisionId);
        }
        return (await q
          .orderBy(sql`CASE WHEN p.status = 'open' THEN 0 ELSE 1 END`, 'asc')
          .orderBy('p.page_no', 'asc')
          .orderBy('p.pin_no', 'asc')
          .limit(PROJECT_PROOF_ADVISOR_PINS_SCAN_MAX)
          .execute()) as RawPinRow[];
      })(),
      checkProjectsVyAccess(ctx.trx, ctx.orgId, userId, ctx.actor),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const allLinkedTaskIds = [
      ...new Set(
        pinRows
          .map((p) => p.linked_task_id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ];

    const userIdsForRedaction = [
      ...new Set(
        [
          proofRow.created_by,
          proofRow.decided_by_user_id,
          ...revisionRows.map((r) => r.uploaded_by),
          ...pinRows.map((p) => p.created_by),
          ...pinRows.map((p) => p.resolved_by),
        ].filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ];

    const [linkedTaskRows, memberProfileRows] = await Promise.all([
      allLinkedTaskIds.length > 0
        ? (ctx.trx
            .selectFrom('ludy_projects.project_task as pt')
            .innerJoin('ludy_kernel.task as t', (join) =>
              join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
            )
            .select(['t.id as id', 't.title as title', 't.status as status', 'pt.priority as priority'])
            .where('pt.org_id', '=', ctx.orgId)
            .where('pt.project_id', '=', project.id)
            .where('t.id', 'in', allLinkedTaskIds)
            .limit(PROJECT_PROOF_ADVISOR_PINS_SCAN_MAX)
            .execute() as Promise<RawLinkedTaskRow[]>)
        : Promise.resolve([] as RawLinkedTaskRow[]),
      userIdsForRedaction.length > 0
        ? sql<{ user_id: string; display_name: string | null; email: string | null }>`
            SELECT user_id, display_name, email
            FROM ludy_kernel.member_profiles(${userIdsForRedaction}::uuid[])
          `
            .execute(ctx.trx)
            .then((r) => r.rows)
        : Promise.resolve([]),
    ]);

    const dynamicRedactTokens: string[] = [];
    const pushRedact = (val: string | null | undefined) => {
      const cleaned = val?.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleaned && cleaned.length >= 3) dynamicRedactTokens.push(cleaned);
    };
    pushRedact(proofRow.decided_by_name);
    for (const p of pinRows) pushRedact(p.author_name);
    for (const mp of memberProfileRows) {
      pushRedact(mp.display_name);
      pushRedact(mp.email);
    }

    const visibleTaskIdSet = new Set(linkedTaskRows.map((t) => t.id));
    const revisions: ProjectProofAdvisorRevisionSource[] = revisionRows.map((r) => {
      const revNo = Number(r.revision_no);
      return {
        id: r.id,
        revisionNo: revNo,
        filename: stripProofAdvisorPii(r.filename, 140, dynamicRedactTokens) || `revision-v${revNo}`,
        pageCount: Number(r.page_count),
        notes: r.notes ? stripProofAdvisorPii(r.notes, 240, dynamicRedactTokens) || null : null,
        createdOn: toDateString(r.created_at) ?? asOfDate,
      };
    });

    const cleanProjectName =
      stripProofAdvisorPii(project.name, 160, dynamicRedactTokens) || 'Project';
    const cleanProofTitle =
      stripProofAdvisorPii(proofRow.title, 180, dynamicRedactTokens) || proofRow.code;
    const displayProofTitle = sliceUtf16Safe(
      proofRow.title.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() || proofRow.code,
      200,
    );

    const proof: ProjectProofAdvisorProofSource = {
      id: proofRow.id,
      code: proofRow.code,
      title: cleanProofTitle,
      description: proofRow.description
        ? stripProofAdvisorPii(proofRow.description, 400, dynamicRedactTokens) || null
        : null,
      deliverableKind: proofRow.deliverable_kind,
      status: proofRow.status,
      portalVisible: Boolean(proofRow.portal_visible),
      currentRevisionNo: Number(proofRow.current_revision_no),
      decision: proofRow.decision,
      decisionNote: proofRow.decision_note
        ? stripProofAdvisorPii(proofRow.decision_note, 300, dynamicRedactTokens) || null
        : null,
      tainted: Boolean(proofRow.tainted),
    };

    const pins: ProjectProofAdvisorPinSource[] = pinRows.map((row) => {
      const cleanBody =
        stripProofAdvisorPii(row.body, 360, dynamicRedactTokens) ||
        (locale === 'en' ? `Feedback pin #${Number(row.pin_no)}` : `Ghim góp ý #${Number(row.pin_no)}`);
      const isTainted = Boolean(row.tainted) || row.author_kind === 'client';
      const linkedTaskId =
        row.linked_task_id && visibleTaskIdSet.has(row.linked_task_id) ? row.linked_task_id : null;
      return {
        id: row.id,
        revisionId: row.revision_id,
        revisionNo: Number(row.revision_no),
        pinNo: Number(row.pin_no),
        pageNo: Number(row.page_no),
        body: cleanBody,
        authorKind: row.author_kind,
        status: row.status,
        tainted: isTainted,
        linkedTaskId,
        changeKind: classifyPinChangeKind(cleanBody),
      };
    });

    const linkedTasks: ProjectProofAdvisorLinkedTaskSource[] = linkedTaskRows
      .slice(0, PROJECT_PROOF_ADVISOR_LINKED_TASKS_SCAN_MAX)
      .map((row) => ({
        id: row.id,
        title: stripProofAdvisorPii(row.title, 160, dynamicRedactTokens) || 'Task',
        status: row.status,
        priority: row.priority,
      }));

    const openPins = pins.filter((p) => p.status === 'open');
    const resolvedPinCount = pins.length - openPins.length;
    const clientTaintedPinCount = pins.filter((p) => p.tainted || p.authorKind === 'client').length;
    const unlinkedOpenPinCount = openPins.filter((p) => p.linkedTaskId === null).length;

    const stats: ProjectProofAdvisorStats = {
      revisionCount: totalRevisionCount,
      totalPinCount: pins.length,
      openPinCount: openPins.length,
      resolvedPinCount,
      clientTaintedPinCount,
      unlinkedOpenPinCount,
      linkedTaskCount: linkedTasks.length,
    };

    const {
      clusters: deterministicClusters,
      proposals: deterministicTaskProposals,
      omittedOpenPinCount,
    } = buildDeterministicClustersAndProposals({
      locale,
      proofCode: proof.code,
      pins,
    });

    const distinctPinRevisions = new Set(pins.map((p) => p.revisionId));
    const hasScopeChange = openPins.some((p) => p.changeKind === 'scope_change');

    const verifiedFlagCodes: ProjectProofAdvisorFlagCode[] = [];
    if (stats.openPinCount > 0) {
      verifiedFlagCodes.push('OPEN_PINS_PENDING');
    } else {
      verifiedFlagCodes.push('NO_OPEN_PINS');
    }
    if (stats.clientTaintedPinCount > 0 || proof.tainted) {
      verifiedFlagCodes.push('CLIENT_TAINTED_FEEDBACK');
    }
    if (proof.status === 'changes_requested' || proof.decision === 'changes_requested') {
      verifiedFlagCodes.push('CHANGES_REQUESTED');
    }
    if (stats.unlinkedOpenPinCount > 0) {
      verifiedFlagCodes.push('UNLINKED_OPEN_PINS');
    }
    if (!input.revisionId && distinctPinRevisions.size >= 2) {
      verifiedFlagCodes.push('MULTI_REVISION_FEEDBACK');
    }
    if (hasScopeChange) {
      verifiedFlagCodes.push('SCOPE_CHANGE_SIGNAL');
    }

    const deterministicSummary = buildDeterministicSummary({
      locale,
      proofCode: proof.code,
      stats,
      clusterCount: deterministicClusters.length,
      hasScopeChange,
      omittedOpenPinCount,
    });
    const deterministicClientReplyDraft = buildDeterministicClientReply({
      locale,
      proofCode: proof.code,
      stats,
      clusterCount: deterministicClusters.length,
      hasScopeChange,
      omittedOpenPinCount,
    });
    const deterministicHighlights = buildDeterministicHighlights({
      locale,
      proofCode: proof.code,
      stats,
      flags: verifiedFlagCodes,
      proposalCount: deterministicTaskProposals.length,
      omittedOpenPinCount,
    });

    return {
      projectId: project.id,
      projectName: cleanProjectName,
      asOfDate,
      locale,
      proof,
      displayProofTitle,
      revisions,
      pins,
      linkedTasks,
      stats,
      verifiedFlagCodes,
      deterministicSummary,
      deterministicClusters,
      deterministicTaskProposals,
      deterministicClientReplyDraft,
      deterministicHighlights,
      aiAllowed: aiAccess.reason !== 'forbidden',
      aiStopped: aiAccess.reason === 'paused' || aiMeta.aiStopped,
      aiBudgetSpent: aiAccess.reason === 'budget' || aiMeta.aiBudgetSpent,
    };
  },
});

export const projectProofApplyProposal = defineCommand({
  name: 'projects.proof.apply_proposal',
  input: zProjectProofApplyProposalInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectProofApplyProposalResult> => {
    const userId = userOf(ctx.actor);
    const uniquePinIds = [...new Set(input.pinIds)].sort();

    // Canonical lock order: read unlocked before nested kernel.task.create_from_template,
    // then lock project -> project_deliverable_proof -> project_deliverable_proof_pin (ordered by id)
    // so any conflict rolls back atomically with zero orphan tasks.
    const initialProject = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(initialProject);
    assertCanManage(ctx, initialProject, userId);

    const initialProof = await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select(['id', 'code', 'status', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', initialProject.id)
      .where('id', '=', input.proofId)
      .executeTakeFirst();
    if (!initialProof) {
      throw new DomainError(
        'PROJECT_PROOF_NOT_FOUND',
        404,
        'Không tìm thấy bản duyệt bàn giao này trong dự án',
      );
    }
    if (initialProof.status === 'archived' || initialProof.archived_at !== null) {
      throw new DomainError('PROJECT_PROOF_ARCHIVED', 409, 'Bản duyệt bàn giao này đã được lưu trữ');
    }

    const initialPins = await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof_pin')
      .select(['id', 'status', 'linked_task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', initialProject.id)
      .where('proof_id', '=', initialProof.id)
      .where('id', 'in', uniquePinIds)
      .execute();
    if (initialPins.length !== uniquePinIds.length) {
      throw new DomainError(
        'PROJECT_PROOF_PIN_NOT_FOUND',
        404,
        'Không tìm thấy ghim góp ý này trong bản duyệt',
      );
    }
    if (initialPins.some((p) => p.status !== 'open')) {
      throw new DomainError(
        'PROJECT_PROOF_PIN_ALREADY_RESOLVED',
        409,
        'Một hoặc nhiều ghim trong đề xuất đã được xử lý, vui lòng tải lại bản duyệt',
      );
    }
    const initialUnlinkedCount = initialPins.filter((p) => p.linked_task_id === null).length;
    if (initialUnlinkedCount === 0) {
      throw new DomainError(
        'PROJECT_PROOF_PIN_TASK_ALREADY_LINKED',
        409,
        'Các ghim trong đề xuất này đã được gắn công việc trước đó',
      );
    }
    const initialLinkedTaskByPin = new Map(initialPins.map((p) => [p.id, p.linked_task_id]));

    // Always mark tasks created from @Vy proof proposals as tainted=true so AI-authored and
    // client-portal feedback text never bypasses tainted-run R1+ guardrails.
    const created = await ctx.run<{ taskId: string }>('kernel.task.create_from_template', {
      templateId: null,
      title: sliceUtf16Safe(input.title, 300),
      description: input.description ? sliceUtf16Safe(input.description, 10_000) : null,
      due: null,
      tainted: true,
    });
    if (input.assigneePositionId !== undefined && input.assigneePositionId !== null) {
      await ctx.run('kernel.task.update', {
        id: created.taskId,
        assigneePositionId: input.assigneePositionId,
      });
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    const columns = await loadProjectColumns(ctx.trx, ctx.orgId, project.id, false);
    const columnId = columns.length > 0 ? resolveTaskColumnId(columns, null, 'todo') : null;
    const taskNumber = await allocateProjectTaskNumber(ctx.trx, ctx.orgId, project.id, ctx.now);
    await ctx.trx
      .insertInto('ludy_projects.project_task')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        task_id: created.taskId,
        task_number: taskNumber,
        column_id: columnId,
        priority: input.priority,
        issue_type: 'task',
        added_by: userId,
        created_at: ctx.now,
      })
      .execute();

    const proof = await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select(['id', 'code', 'status', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.proofId)
      .forShare()
      .executeTakeFirst();
    if (!proof) {
      throw new DomainError(
        'PROJECT_PROOF_NOT_FOUND',
        404,
        'Không tìm thấy bản duyệt bàn giao này trong dự án',
      );
    }
    if (proof.status === 'archived' || proof.archived_at !== null) {
      throw new DomainError('PROJECT_PROOF_ARCHIVED', 409, 'Bản duyệt bàn giao này đã được lưu trữ');
    }

    const lockedPins = await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof_pin')
      .select(['id', 'status', 'linked_task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('proof_id', '=', proof.id)
      .where('id', 'in', uniquePinIds)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();
    if (lockedPins.length !== uniquePinIds.length) {
      throw new DomainError(
        'PROJECT_PROOF_PIN_NOT_FOUND',
        404,
        'Không tìm thấy ghim góp ý này trong bản duyệt',
      );
    }
    if (lockedPins.some((p) => p.status !== 'open')) {
      throw new DomainError(
        'PROJECT_PROOF_PIN_ALREADY_RESOLVED',
        409,
        'Một hoặc nhiều ghim trong đề xuất đã được xử lý, vui lòng tải lại bản duyệt',
      );
    }

    const unlinkedPinIds = lockedPins
      .filter((p) => p.linked_task_id === null)
      .map((p) => p.id);
    const linkStateChanged = lockedPins.some(
      (p) => (initialLinkedTaskByPin.get(p.id) ?? null) !== p.linked_task_id,
    );
    if (unlinkedPinIds.length === 0 || linkStateChanged) {
      throw new DomainError(
        'PROJECT_PROOF_PIN_TASK_ALREADY_LINKED',
        409,
        'Trạng thái liên kết ghim đã thay đổi, vui lòng tải lại bản duyệt trước khi thử lại',
      );
    }

    await ctx.trx
      .updateTable('ludy_projects.project_deliverable_proof_pin')
      .set({
        linked_task_id: created.taskId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('proof_id', '=', proof.id)
      .where('id', 'in', unlinkedPinIds)
      .execute();

    ctx.audit({
      projectId: project.id,
      proofId: proof.id,
      taskId: created.taskId,
      pinIds: uniquePinIds,
      linkedPinIds: unlinkedPinIds,
      tainted: true,
    });
    await ctx.emit('projects.task.created', {
      projectId: project.id,
      taskId: created.taskId,
      via: 'projects.proof_advisor_proposal',
    });
    await ctx.emit('projects.proof.proposal_applied', {
      projectId: project.id,
      proofId: proof.id,
      taskId: created.taskId,
      linkedPinIds: unlinkedPinIds,
    });

    return {
      taskId: created.taskId,
      linkedPinIds: unlinkedPinIds,
      tainted: true,
    };
  },
});

export const projectProofAdvisorCommands: CommandDef<unknown, unknown>[] = [
  projectProofApplyProposal as unknown as CommandDef<unknown, unknown>,
];

export const projectProofAdvisorQueries: QueryDef<unknown, unknown>[] = [
  projectProofAdvisorSource as unknown as QueryDef<unknown, unknown>,
];
