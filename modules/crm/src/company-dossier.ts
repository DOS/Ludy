// SPDX-License-Identifier: AGPL-3.0-only
// Partner pitch deck & company profile 3-column verifiable dossier module (#9552 Slice 2b):
// - Pure module: zero network/HTTP imports; external extract, MST lookup, and website probe run out-of-tx in apps/kernel.
// - Works 100% with AI off via deterministic slide/page-cited claim extraction, MST checksum parsing, and public URL origin parsing.
// - Enforces strict 3-column anti-hallucination separation and never fabricates revenue or shareholder structures for unlisted SMEs.
// - Exposes vendor-neutral MCP read (crm.mcp.dossier_get) and write (crm.dossier.attach_research) tools with tainted: true & actorOrigin: 'mcp'.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { readTaxLookupSwitch } from '@ludy/kernel';
import {
  CRM_DOSSIER_CLAIMS_MAX,
  CRM_DOSSIER_IDENTIFIERS_MAX,
  CRM_DOSSIER_MCP_RESEARCH_MAX,
  CRM_DOSSIER_QUESTIONS_MAX,
  CRM_DOSSIER_REQUESTED_EVENT,
  normalizePartyWebsite,
  plainLine,
  vietnamToday,
  zCrmDossierApplyToCompanyInput,
  zCrmDossierAttachResearchInput,
  zCrmDossierDeckClaims,
  zCrmDossierGetInput,
  zCrmDossierListInput,
  zCrmDossierMstFact,
  zCrmDossierPublicVerified,
  zCrmDossierRequestResearchInput,
  zCrmDossierRequestedEventPayload,
  zCrmDossierUnverifiedAndQuestions,
  zCrmDossierWebsiteFact,
  zCrmMcpDossierGetInput,
  zId,
  type CrmCompanyDossier,
  type CrmDossierApplyField,
  type CrmDossierApplyToCompanyOutput,
  type CrmDossierAttachResearchOutput,
  type CrmDossierClaim,
  type CrmDossierDeckClaims,
  type CrmDossierGap,
  type CrmDossierGapCode,
  type CrmDossierListOutput,
  type CrmDossierMcpResearchEntry,
  type CrmDossierMstFact,
  type CrmDossierPublicVerified,
  type CrmDossierQuestion,
  type CrmDossierRequestResearchOutput,
  type CrmDossierStatus,
  type CrmDossierTaxCodeRef,
  type CrmDossierTopic,
  type CrmDossierUnverifiedAndQuestions,
  type CrmDossierWebsiteFact,
  type CrmDossierWebsiteRef,
  type CrmEnrichmentApplyOutput,
  type CrmMcpDossierGetOutput,
  type EnrichmentSource,
} from '@ludy/kernel-contract';
import { parseTaxCode } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  requireMcpGrant,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const ERASED_PARTY_NAME = 'Đã xóa theo yêu cầu';
const ERASED_TEXT_MARK = '[đã xóa]';
const DOSSIER_WAKE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DOSSIER_WAKE_GRANTS_MAX = 100;
const QUOTE_MIN_CHARS = 6;
const QUOTE_MAX_CHARS = 280;
const PAGES_MAX = 60;
const PAGE_CHARS_MAX = 2_000;
const TOTAL_CHARS_MAX = 30_000;

const NEEDS_VERIFICATION: ReadonlySet<CrmDossierTopic> = new Set([
  'revenue',
  'funding',
  'shareholders',
  'traction',
]);

const RESERVED_WEB_SUFFIXES = [
  '.invalid',
  '.example',
  '.test',
  '.localhost',
  '.local',
  '.internal',
  '.arpa',
  '.onion',
  '.example.com',
  '.example.org',
  '.example.net',
] as const;

const PHONE_LABEL_BEFORE =
  /(?:sdt|dt|tel|phone(?: no)?|mobile|hotline|zalo|fax|call|goi|lien he|di dong|so dien thoai)\s*[:.#-]?\s*$/;
const TAX_CODE_RE = /(?<![\d-])\d{10}(?:-?\d{3})?(?![\d-])/g;
const URL_IN_TEXT_RE =
  /\bhttps?:\/\/[^\s<>"'`]+|(?<![\p{L}\p{N}@._-])www\.[\p{L}\p{N}.-]+\.[a-z]{2,24}(?:\/[^\s<>"'`]*)?/giu;
const INJECTION_CUE_RE =
  /(?:ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions?|system\s+prompt|developer\s+message|<\/?(?:script|iframe|system|assistant|user)\b|<<<|>>>|bo qua (?:tat ca )?huong dan)/i;
const COMPANY_NAME_CUE_RE =
  /\b(?:cong ty|ctcp|tnhh|co phan|tap doan|doanh nghiep|jsc|corp|corporation|limited|ltd|inc|llc|company|group|holdings)\b/i;
const PERSONAL_CONTACT_LINE_RE =
  /(?:^|\b)(?:lien he|contact|mr\.?|ms\.?|mrs\.?|anh\s|chi\s|sdt|dt|hotline|zalo|tel|phone|mobile)(?:\b|:)|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|(?:\+?84|0)\s*\d[\d\s.-]{7,11}\d/i;

const TOPIC_KEYWORDS: ReadonlyArray<readonly [CrmDossierTopic, RegExp]> = [
  ['revenue', /\b(?:doanh thu|loi nhuan|revenue|profit|ebitda|gmv|arr|mrr|turnover)\b/],
  ['funding', /\b(?:goi von|vong von|dau tu|nha dau tu|funding|investors?|seed|series [a-e]|raised?)\b/],
  ['shareholders', /\b(?:co dong|co cau co dong|ty le so huu|so huu co phan|von dieu le|cap table|shareholders?|ownership|equity)\b/],
  ['traction', /\b(?:tang truong|nguoi dung|growth|users|traction|downloads?)\b/],
  ['customers', /\b(?:khach hang|doi tac|customers?|clients?|partners?)\b/],
  ['team', /\b(?:doi ngu|nha sang lap|sang lap|founders?|ceo|cto|team)\b/],
  ['market', /\b(?:thi truong|market size|markets?)\b/],
  ['product', /\b(?:san pham|dich vu|giai phap|products?|services?|solutions?|platform)\b/],
  ['company', COMPANY_NAME_CUE_RE],
];

function isSafePublicCompanyName(raw: string): boolean {
  const cleaned = stripControls(raw);
  if (!cleaned || Array.from(cleaned).length > 160) return false;
  const folded = foldAscii(cleaned);
  if (!COMPANY_NAME_CUE_RE.test(folded)) return false;
  if (PERSONAL_CONTACT_LINE_RE.test(folded)) return false;
  return true;
}

function foldAscii(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function stripControls(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clipChars(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join('').trimEnd();
}

function isQuotableLine(text: string): boolean {
  if (INJECTION_CUE_RE.test(text)) return false;
  if (/https?:\/\/|www\./i.test(text)) return false;
  if (/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(text)) return false;
  return true;
}

function classifyTopic(text: string): CrmDossierTopic | null {
  const folded = foldAscii(text);
  for (const [topic, re] of TOPIC_KEYWORDS) {
    if (re.test(folded)) return topic;
  }
  return null;
}

/** Validates and returns a public HTTPS origin (scheme + host only), refusing private/reserved/IP/credentialed hosts. */
export function normalizePublicHttpsOrigin(raw: string): { url: string; host: string } | null {
  const trimmed = raw.replace(/[.,;:!?)\]}]+$/u, '').trim();
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const normalized = normalizePartyWebsite(candidate);
  if (!normalized) return null;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null;
  const host = parsed.hostname.toLowerCase();
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) return null;
  if (/^\d+$/.test(host.slice(host.lastIndexOf('.') + 1))) return null;
  if (RESERVED_WEB_SUFFIXES.some((s) => host.endsWith(s) || host === s.slice(1))) return null;
  const bare = host.replace(/^www\./, '');
  return { url: `https://${host}`, host: bare };
}

/** Validates a public HTTPS URL (keeping path/query up to 512 chars for external research citations), rejecting private/reserved/IP hosts. */
export function normalizePublicHttpsCitationUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[\s\p{Cc}]/u.test(trimmed) || !/^https:\/\//i.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.port !== '' && parsed.port !== '443') return null;
  // Validate only the origin through normalizePartyWebsite so valid 255-512 char article paths/queries are preserved.
  const originNormalized = normalizePartyWebsite(parsed.origin);
  if (!originNormalized) return null;
  const host = parsed.hostname.toLowerCase();
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) return null;
  if (/^\d+$/.test(host.slice(host.lastIndexOf('.') + 1))) return null;
  if (RESERVED_WEB_SUFFIXES.some((s) => host.endsWith(s) || host === s.slice(1))) return null;
  parsed.hash = '';
  const out = parsed.toString();
  return out.length <= 512 ? out : null;
}

export interface DossierSourcePage {
  page: number;
  text: string;
}

/**
 * Deterministic deck parser (works 100% with AI off):
 * extracts verbatim page-cited claims, checksum-valid enterprise MST codes, and SSRF-safe website origins.
 */
export function extractDeterministicCompanyDossier(input: {
  pages: readonly DossierSourcePage[];
  totalPages?: number;
}): CrmDossierDeckClaims {
  const ordered = [...input.pages]
    .filter((p) => Number.isInteger(p.page) && p.page >= 1 && p.page <= 10_000)
    .sort((a, b) => a.page - b.page);

  const boundedPages: Array<{ page: number; lines: string[]; text: string }> = [];
  const seenPages = new Set<number>();
  let totalChars = 0;
  let truncated = false;

  for (const raw of ordered) {
    if (seenPages.has(raw.page)) continue;
    seenPages.add(raw.page);
    const cleanedLines = raw.text
      .normalize('NFC')
      .replace(/[\p{Cf}\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[\p{Cc}]/gu, ' ').replace(/[\t ]+/g, ' ').trim())
      .filter((line) => line.length > 0);
    if (cleanedLines.length === 0) continue;
    if (boundedPages.length >= PAGES_MAX || totalChars >= TOTAL_CHARS_MAX) {
      truncated = true;
      break;
    }
    let text = cleanedLines.join('\n');
    const budget = Math.min(PAGE_CHARS_MAX, TOTAL_CHARS_MAX - totalChars);
    if (Array.from(text).length > budget) {
      text = clipChars(text, budget);
      truncated = true;
    }
    totalChars += Array.from(text).length;
    boundedPages.push({ page: raw.page, lines: text.split('\n'), text });
  }

  const claims: CrmDossierClaim[] = [];
  const seenClaimKeys = new Set<string>();
  const taxCodes: CrmDossierTaxCodeRef[] = [];
  const seenTax = new Set<string>();
  const websites: CrmDossierWebsiteRef[] = [];
  const seenHost = new Set<string>();
  let detectedCompanyName: string | null = null;

  for (const p of boundedPages) {
    const topicsOnPage = new Set<CrmDossierTopic>();
    for (let i = 0; i < p.lines.length; i += 1) {
      const line = p.lines[i] ?? '';
      const quote = clipChars(stripControls(line), QUOTE_MAX_CHARS);
      if (Array.from(quote).length < QUOTE_MIN_CHARS || !isQuotableLine(quote)) continue;

      if (detectedCompanyName === null && isSafePublicCompanyName(quote)) {
        detectedCompanyName = clipChars(quote, 200);
      }

      if (claims.length >= CRM_DOSSIER_CLAIMS_MAX) continue;
      const topic = classifyTopic(quote);
      const dedupeKey = `${p.page}\u0000${quote.toLowerCase()}`;
      if (seenClaimKeys.has(dedupeKey)) continue;

      if (topic !== null && !topicsOnPage.has(topic)) {
        topicsOnPage.add(topic);
        seenClaimKeys.add(dedupeKey);
        claims.push({
          page: p.page,
          topic,
          quote,
          basis: 'self_reported',
          needsVerification: NEEDS_VERIFICATION.has(topic),
        });
      } else if (i === 0 && topic === null) {
        seenClaimKeys.add(dedupeKey);
        claims.push({
          page: p.page,
          topic: 'other',
          quote,
          basis: 'self_reported',
          needsVerification: false,
        });
      }
    }

    for (const match of p.text.matchAll(TAX_CODE_RE)) {
      if (taxCodes.length >= CRM_DOSSIER_IDENTIFIERS_MAX) break;
      const info = parseTaxCode(match[0]);
      if (!info || info.kind === 'individual' || info.checksumValid !== true || seenTax.has(info.normalized)) continue;
      const before = foldAscii(p.text.slice(Math.max(0, (match.index ?? 0) - 24), match.index ?? 0));
      if (PHONE_LABEL_BEFORE.test(before)) continue;
      seenTax.add(info.normalized);
      taxCodes.push({ value: info.normalized, kind: info.kind, page: p.page });
    }

    for (const match of p.text.matchAll(URL_IN_TEXT_RE)) {
      if (websites.length >= CRM_DOSSIER_IDENTIFIERS_MAX) break;
      const origin = normalizePublicHttpsOrigin(match[0]);
      if (!origin || seenHost.has(origin.host)) continue;
      seenHost.add(origin.host);
      websites.push({ url: origin.url, host: origin.host, page: p.page });
    }
  }

  return {
    source: 'deterministic',
    pagesRead: boundedPages.length,
    totalPages: Math.max(input.totalPages ?? ordered.length, boundedPages.length),
    truncated,
    detectedCompanyName,
    claims,
    identifiers: { taxCodes, websites },
  };
}

const GAP_COPY: Readonly<Record<CrmDossierGapCode, { topic: CrmDossierTopic | 'identity'; vi: string; en: string; qVi: string; qEn: string }>> = {
  revenue_unverified: {
    topic: 'revenue',
    vi: 'Doanh thu hoặc lợi nhuận do đối tác tự công bố trong tài liệu; doanh nghiệp chưa niêm yết tại Việt Nam không có báo cáo tài chính công khai.',
    en: 'Revenue or profit figures are self-reported in the deck; unlisted companies in Vietnam do not publish public financial statements.',
    qVi: 'Anh/chị có thể chia sẻ cơ cấu doanh thu theo nhóm khách hàng và kỳ đối chiếu gần nhất không?',
    qEn: 'Could you share the revenue breakdown by customer segment and the latest audited period?',
  },
  funding_unverified: {
    topic: 'funding',
    vi: 'Thông tin gọi vốn hoặc nhà đầu tư do đối tác tự nêu và chưa đối chiếu từ nguồn công khai.',
    en: 'Funding or investor claims are self-reported and have not been cross-checked against public filings.',
    qVi: 'Tình trạng giải ngân vòng vốn hiện tại và kế hoạch sử dụng vốn cho giai đoạn hợp tác này ra sao?',
    qEn: 'What is the current status of the funding round and how does it support our upcoming collaboration?',
  },
  shareholders_unverified: {
    topic: 'shareholders',
    vi: 'Cơ cấu cổ đông hoặc vốn điều lệ chưa có xác minh từ Giấy chứng nhận đăng ký doanh nghiệp mới nhất.',
    en: 'Shareholder structure and charter capital are unverified without the latest business registration certificate.',
    qVi: 'Ai là người đại diện theo pháp luật và cấp phê duyệt hợp đồng cuối cùng phía công ty mình?',
    qEn: 'Who is the legal representative and final contract signatory on your company side?',
  },
  traction_unverified: {
    topic: 'traction',
    vi: 'Số liệu tăng trưởng hoặc quy mô khách hàng là thông tin tự khai trong tài liệu giới thiệu.',
    en: 'Growth and customer traction metrics are self-reported in the pitch deck.',
    qVi: 'Những khách hàng tiêu biểu nào đang vận hành thực tế giải pháp của bên mình và kết quả đo lường là gì?',
    qEn: 'Which reference customers are currently running your solution in production and what outcomes were measured?',
  },
  tax_code_missing: {
    topic: 'identity',
    vi: 'Tài liệu không ghi mã số thuế doanh nghiệp (10 hoặc 13 chữ số) để đối chiếu pháp nhân.',
    en: 'The deck does not include an enterprise tax code (10 or 13 digits) for legal entity verification.',
    qVi: 'Anh/chị cho xin mã số thuế và tên pháp nhân xuất hóa đơn của công ty để bộ phận vận hành đối chiếu nhé?',
    qEn: 'Could you provide the legal entity name and tax code used for invoicing so we can verify registration?',
  },
  website_missing: {
    topic: 'identity',
    vi: 'Tài liệu không nêu website chính thức công khai của doanh nghiệp.',
    en: 'The deck does not list a public official company website.',
    qVi: 'Website chính thức và kênh giới thiệu sản phẩm công khai của công ty hiện là địa chỉ nào?',
    qEn: 'What is your official public company website and product documentation channel?',
  },
  mst_unverified: {
    topic: 'identity',
    vi: 'Chưa xác minh được tình trạng hoạt động của mã số thuế trên cổng tra cứu doanh nghiệp.',
    en: 'Enterprise tax code status could not be confirmed from the public tax lookup registry.',
    qVi: 'Mã số thuế trên tài liệu hiện còn đang hoạt động bình thường hay công ty đã đổi pháp nhân/địa chỉ gần đây?',
    qEn: 'Is the tax code listed in the deck currently active, or has the legal entity or address recently changed?',
  },
  website_unreachable: {
    topic: 'identity',
    vi: 'Không thể truy cập trang chủ công khai của website nêu trong tài liệu qua HTTPS.',
    en: 'The public website referenced in the deck could not be reached over HTTPS.',
    qVi: 'Trang web công ty hiện đang bảo trì hay đã chuyển sang tên miền chính thức khác?',
    qEn: 'Is the company website currently under maintenance or operating under a different primary domain?',
  },
};

/** Builds Column 3 (Unverified Gaps & Suggested Meeting Questions) deterministically with explicit unlisted-SME disclosure. */
export function buildUnverifiedAndQuestions(input: {
  deckClaims: CrmDossierDeckClaims;
  mst: CrmDossierMstFact | null;
  website: CrmDossierWebsiteFact | null;
  locale: 'vi' | 'en';
  extraQuestions?: readonly CrmDossierQuestion[];
}): CrmDossierUnverifiedAndQuestions {
  const codes = new Set<CrmDossierGapCode>();
  for (const claim of input.deckClaims.claims) {
    if (claim.topic === 'revenue') codes.add('revenue_unverified');
    else if (claim.topic === 'funding') codes.add('funding_unverified');
    else if (claim.topic === 'shareholders') codes.add('shareholders_unverified');
    else if (claim.topic === 'traction') codes.add('traction_unverified');
  }
  if (input.deckClaims.identifiers.taxCodes.length === 0 && input.mst === null) {
    codes.add('tax_code_missing');
  } else if (input.mst && input.mst.status !== 'verified') {
    codes.add('mst_unverified');
  }
  if (input.deckClaims.identifiers.websites.length === 0 && input.website === null) {
    codes.add('website_missing');
  } else if (input.website && input.website.status !== 'reachable') {
    codes.add('website_unreachable');
  }

  const order: readonly CrmDossierGapCode[] = [
    'revenue_unverified',
    'funding_unverified',
    'shareholders_unverified',
    'traction_unverified',
    'tax_code_missing',
    'mst_unverified',
    'website_missing',
    'website_unreachable',
  ];

  const gaps: CrmDossierGap[] = [];
  const questions: CrmDossierQuestion[] = [];
  const seenQuestions = new Set<string>();

  for (const code of order) {
    if (!codes.has(code)) continue;
    const spec = GAP_COPY[code];
    gaps.push({
      code,
      topic: spec.topic,
      reason: input.locale === 'vi' ? spec.vi : spec.en,
    });
    if (questions.length < CRM_DOSSIER_QUESTIONS_MAX) {
      const text = input.locale === 'vi' ? spec.qVi : spec.qEn;
      const key = text.toLowerCase();
      if (!seenQuestions.has(key)) {
        seenQuestions.add(key);
        questions.push({
          topic: spec.topic === 'identity' ? 'company' : spec.topic,
          text,
        });
      }
    }
  }

  if (input.extraQuestions) {
    for (const q of input.extraQuestions) {
      if (questions.length >= CRM_DOSSIER_QUESTIONS_MAX) break;
      const key = q.text.trim().toLowerCase();
      if (!seenQuestions.has(key)) {
        seenQuestions.add(key);
        questions.push(q);
      }
    }
  }

  if (questions.length === 0) {
    questions.push({
      topic: 'company',
      text:
        input.locale === 'vi'
          ? 'Mục tiêu ưu tiên và tiêu chí đánh giá thành công của bên mình trong 3 tháng hợp tác đầu tiên là gì?'
          : 'What are your top priorities and success criteria for the first 90 days of working together?',
    });
  }

  const smeDisclosure =
    input.locale === 'vi'
      ? 'Lưu ý doanh nghiệp chưa niêm yết tại Việt Nam: doanh thu, lợi nhuận, vòng gọi vốn và cơ cấu cổ đông không có dữ liệu công khai; mọi con số trong tài liệu đều là tự khai cho đến khi đối tác cung cấp chứng từ đối chiếu.'
      : 'Unlisted Vietnam SME notice: revenue, profit, funding rounds, and shareholder structures are not publicly filed; all figures in the deck remain self-reported until confirmed with supporting records.';

  return { gaps, questions, smeDisclosure };
}

function userOf(actor: CommandContext['actor'] | QueryContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới thực hiện được thao tác hồ sơ công ty');
  }
  return actor.userId;
}

interface RawDossierRow {
  id: string;
  party_id: string | null;
  deal_id: string | null;
  source_file_id: string | null;
  source_filename: string;
  status: CrmDossierStatus;
  deck_claims: unknown;
  public_verified: unknown;
  unverified_and_questions: unknown;
  created_by_user_id: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function defaultDeckClaims(): CrmDossierDeckClaims {
  return {
    source: 'deterministic',
    pagesRead: 0,
    totalPages: 0,
    truncated: false,
    detectedCompanyName: null,
    claims: [],
    identifiers: { taxCodes: [], websites: [] },
  };
}

function defaultPublicVerified(): CrmDossierPublicVerified {
  return { mst: null, website: null, mcpResearch: [] };
}

function defaultUnverified(): CrmDossierUnverifiedAndQuestions {
  return {
    gaps: [],
    questions: [],
    smeDisclosure:
      'Doanh nghiệp chưa niêm yết tại Việt Nam không công bố công khai doanh thu hoặc cơ cấu cổ đông.',
  };
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function parseDossierRow(row: RawDossierRow): CrmCompanyDossier {
  const deckParsed = zCrmDossierDeckClaims.safeParse(row.deck_claims);
  const pubParsed = zCrmDossierPublicVerified.safeParse(row.public_verified);
  const unvParsed = zCrmDossierUnverifiedAndQuestions.safeParse(row.unverified_and_questions);
  return {
    id: row.id,
    partyId: row.party_id,
    dealId: row.deal_id,
    sourceFileId: row.source_file_id,
    sourceFilename: row.source_filename,
    status: row.status,
    deckClaims: deckParsed.success ? deckParsed.data : defaultDeckClaims(),
    publicVerified: pubParsed.success ? pubParsed.data : defaultPublicVerified(),
    unverifiedAndQuestions: unvParsed.success ? unvParsed.data : defaultUnverified(),
    createdByUserId: row.created_by_user_id,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export interface CompanyDossierAccessResult {
  partyId: string | null;
  dealId: string | null;
  partyName: string | null;
  partyTaxCode: string | null;
  partyWebsite: string | null;
  taxLookupEnabled: boolean;
  aiStopped?: boolean;
  aiBudgetSpent?: boolean;
  existingDossier: CrmCompanyDossier | null;
}

const zCompanyDossierAccessInput = z
  .strictObject({
    partyId: zId.optional(),
    dealId: zId.optional(),
    idempotencyKey: z.string().trim().min(8).max(128).optional(),
    sourceFilename: z.string().trim().min(1).max(300).optional(),
  })
  .refine((v) => v.partyId !== undefined || v.dealId !== undefined, {
    message: 'Cần chọn công ty hoặc cơ hội',
    path: ['partyId'],
  });

/** Short read-only preflight query verifying writer access, target existence, org tax-lookup switch, and idempotent replay before out-of-tx extract/network I/O. */
export const companyDossierAccess = defineQuery({
  name: 'crm.dossier.access',
  input: zCompanyDossierAccessInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<CompanyDossierAccessResult> => {
    const userId = userOf(ctx.actor);
    let resolvedPartyId = input.partyId ?? null;
    let resolvedDealId: string | null = null;

    if (input.dealId) {
      const deal = await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select(['id', 'party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.dealId)
        .executeTakeFirst();
      if (!deal) {
        throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội này');
      }
      resolvedDealId = deal.id;
      if (resolvedPartyId === null) {
        resolvedPartyId = deal.party_id;
      }
    }

    let partyName: string | null = null;
    let partyTaxCode: string | null = null;
    let partyWebsite: string | null = null;

    if (resolvedPartyId) {
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'name', 'tax_code', 'website', 'company_id', 'kind', 'duplicate_of', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', resolvedPartyId)
        .executeTakeFirst();
      if (!party || party.duplicate_of !== null || party.erased_at !== null || party.name === ERASED_PARTY_NAME) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty hợp lệ');
      }
      // Resolve person-linked deals to the person's active organization so company dossiers always target the company card.
      if (party.kind === 'person') {
        if (party.company_id) {
          const company = await ctx.trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'name', 'tax_code', 'website', 'kind', 'duplicate_of', 'erased_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', party.company_id)
            .executeTakeFirst();
          if (company && company.kind === 'organization' && company.duplicate_of === null && company.erased_at === null && company.name !== ERASED_PARTY_NAME) {
            resolvedPartyId = company.id;
            partyName = company.name;
            partyTaxCode = company.tax_code;
            partyWebsite = company.website;
          } else if (resolvedDealId) {
            resolvedPartyId = null;
          }
        } else if (resolvedDealId) {
          resolvedPartyId = null;
        }
      } else {
        partyName = party.name;
        partyTaxCode = party.tax_code;
        partyWebsite = party.website;
      }
    }

    let existingDossier: CrmCompanyDossier | null = null;
    if (input.idempotencyKey) {
      const idem = await ctx.trx
        .selectFrom('ludy_kernel.idempotency_key')
        .select(['command', 'response'])
        .where('org_id', '=', ctx.orgId)
        .where('actor_key', '=', `user:${userId}`)
        .where('key', '=', input.idempotencyKey)
        .executeTakeFirst();
      if (idem) {
        if (idem.command !== 'crm.dossier.create') {
          throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
        }
        if (idem.response === null) {
          throw new DomainError('BUSY', 409, 'Hồ sơ đối tác đang được xử lý, vui lòng thử lại sau giây lát');
        }
        const wrapped =
          typeof idem.response === 'object' && idem.response !== null && 'value' in idem.response
            ? (idem.response as { value?: unknown }).value
            : idem.response;
        const storedId =
          typeof wrapped === 'object' && wrapped !== null && typeof (wrapped as { id?: unknown }).id === 'string'
            ? (wrapped as { id: string }).id
            : null;
        if (!storedId || !zId.safeParse(storedId).success) {
          throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
        }
        const storedRow = await ctx.trx
          .selectFrom('ludy_crm.company_dossier')
          .select([
            'id',
            'party_id',
            'deal_id',
            'source_file_id',
            'source_filename',
            'status',
            'deck_claims',
            'public_verified',
            'unverified_and_questions',
            'created_by_user_id',
            'created_at',
            'updated_at',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', storedId)
          .executeTakeFirst();
        const safeName = input.sourceFilename ? plainLine(input.sourceFilename, 300) || 'partner-deck' : null;
        if (
          storedRow &&
          storedRow.party_id === resolvedPartyId &&
          storedRow.deal_id === resolvedDealId &&
          (safeName === null || storedRow.source_filename === safeName)
        ) {
          existingDossier = parseDossierRow(storedRow);
        } else {
          throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
        }
      }
    }

    if (existingDossier) {
      return {
        partyId: resolvedPartyId,
        dealId: resolvedDealId,
        partyName,
        partyTaxCode,
        partyWebsite,
        taxLookupEnabled: false,
        aiStopped: false,
        aiBudgetSpent: false,
        existingDossier,
      };
    }

    const [taxLookupEnabled, aiGateRes] = await Promise.all([
      readTaxLookupSwitch(ctx.trx, ctx.orgId),
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
              WHERE k.org_id = ${ctx.orgId}::uuid
                AND k.released_at IS NULL
                AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'crm', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
    ]);
    return {
      partyId: resolvedPartyId,
      dealId: resolvedDealId,
      partyName,
      partyTaxCode,
      partyWebsite,
      taxLookupEnabled,
      aiStopped: Boolean(aiGateRes.rows[0]?.ai_stopped),
      aiBudgetSpent: Boolean(aiGateRes.rows[0]?.budget_spent),
      existingDossier,
    };
  },
});

export const companyDossierList = defineQuery({
  name: 'crm.dossier.list',
  input: zCrmDossierListInput,
  access: ALL,
  handler: async (ctx, input): Promise<CrmDossierListOutput> => {
    let dealPartyId: string | null = null;
    if (input.dealId) {
      const deal = await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select(['id', 'party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.dealId)
        .executeTakeFirst();
      if (!deal) {
        throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội này');
      }
      if (deal.party_id) {
        const dealParty = await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'kind', 'company_id', 'duplicate_of', 'erased_at', 'name'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', deal.party_id)
          .executeTakeFirst();
        if (dealParty && dealParty.duplicate_of === null && dealParty.erased_at === null && dealParty.name !== ERASED_PARTY_NAME) {
          dealPartyId = dealParty.kind === 'person' && dealParty.company_id ? dealParty.company_id : dealParty.id;
        }
      }
    }

    let query = ctx.trx
      .selectFrom('ludy_crm.company_dossier')
      .select([
        'id',
        'party_id',
        'deal_id',
        'source_file_id',
        'source_filename',
        'status',
        'deck_claims',
        'public_verified',
        'unverified_and_questions',
        'created_by_user_id',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId);

    if (input.dealId && input.partyId) {
      const pid = input.partyId;
      const did = input.dealId;
      query = query.where((eb) => eb.or([eb('deal_id', '=', did), eb('party_id', '=', pid)]));
    } else if (input.dealId) {
      const did = input.dealId;
      if (dealPartyId) {
        const pid = dealPartyId;
        query = query.where((eb) => eb.or([eb('deal_id', '=', did), eb('party_id', '=', pid)]));
      } else {
        query = query.where('deal_id', '=', did);
      }
    } else if (input.partyId) {
      query = query.where('party_id', '=', input.partyId);
    }

    const rows = await query
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit)
      .execute();

    return { items: rows.map((row) => parseDossierRow(row)) };
  },
});

export const companyDossierGet = defineQuery({
  name: 'crm.dossier.get',
  input: zCrmDossierGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<CrmCompanyDossier> => {
    const row = await ctx.trx
      .selectFrom('ludy_crm.company_dossier')
      .select([
        'id',
        'party_id',
        'deal_id',
        'source_file_id',
        'source_filename',
        'status',
        'deck_claims',
        'public_verified',
        'unverified_and_questions',
        'created_by_user_id',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.dossierId)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('DOSSIER_NOT_FOUND', 404, 'Không tìm thấy hồ sơ đối tác này');
    }
    return parseDossierRow(row);
  },
});

const zCompanyDossierCreatePublicVerified = z.strictObject({
  mst: zCrmDossierMstFact.extend({ checkedAt: z.iso.datetime({ offset: true }).optional() }).nullable(),
  website: zCrmDossierWebsiteFact.extend({ probedAt: z.iso.datetime({ offset: true }).optional() }).nullable(),
  mcpResearch: zCrmDossierPublicVerified.shape.mcpResearch,
});

const zCompanyDossierCreateInput = z
  .strictObject({
    partyId: zId.nullable().optional(),
    dealId: zId.nullable().optional(),
    sourceFileId: zId.nullable().optional(),
    sourceFilename: z.string().trim().min(1).max(300),
    status: z.enum(['processing', 'ready', 'failed']).default('ready'),
    deckClaims: zCrmDossierDeckClaims,
    publicVerified: zCompanyDossierCreatePublicVerified,
    unverifiedAndQuestions: zCrmDossierUnverifiedAndQuestions,
    requestExternalResearch: z.boolean().default(false),
  })
  .refine((v) => (v.partyId ?? null) !== null || (v.dealId ?? null) !== null, {
    message: 'Hồ sơ đối tác cần gắn với công ty hoặc cơ hội',
    path: ['partyId'],
  });

export const companyDossierCreate = defineCommand({
  name: 'crm.dossier.create',
  input: zCompanyDossierCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) =>
    input.partyId
      ? { type: 'kernel.party', id: input.partyId }
      : input.dealId
        ? { type: 'crm.deal', id: input.dealId }
        : null,
  handler: async (ctx, input): Promise<{ id: string }> => {
    const userId = userOf(ctx.actor);
    if (ctx.actor.type === 'user' && ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới tạo hồ sơ từ tài liệu đối tác');
    }
    let partyId = input.partyId ?? null;
    const dealId = input.dealId ?? null;
    if (dealId) {
      const deal = await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select(['id', 'party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', dealId)
        .executeTakeFirst();
      if (!deal) {
        throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội này');
      }
      let dealCompanyId: string | null = null;
      if (deal.party_id) {
        const dealParty = await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'kind', 'company_id', 'duplicate_of', 'erased_at', 'name'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', deal.party_id)
          .executeTakeFirst();
        if (!dealParty || dealParty.duplicate_of !== null || dealParty.erased_at !== null || dealParty.name === ERASED_PARTY_NAME) {
          throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty hợp lệ');
        }
        if (dealParty.kind === 'organization') {
          dealCompanyId = dealParty.id;
        } else if (dealParty.company_id) {
          const company = await ctx.trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'kind', 'duplicate_of', 'erased_at', 'name'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', dealParty.company_id)
            .executeTakeFirst();
          if (company && company.kind === 'organization' && company.duplicate_of === null && company.erased_at === null && company.name !== ERASED_PARTY_NAME) {
            dealCompanyId = company.id;
          }
        }
      }
      if (partyId === null) {
        partyId = dealCompanyId;
      } else if (partyId !== deal.party_id && partyId !== dealCompanyId) {
        throw new DomainError('DOSSIER_TARGET_MISMATCH', 409, 'Công ty đích không khớp với cơ hội được chọn');
      }
    }
    if (partyId) {
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'kind', 'company_id', 'duplicate_of', 'erased_at', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', partyId)
        .executeTakeFirst();
      if (!party || party.duplicate_of !== null || party.erased_at !== null || party.name === ERASED_PARTY_NAME) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty hợp lệ');
      }
      if (party.kind === 'person') {
        if (party.company_id) {
          const company = await ctx.trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'kind', 'duplicate_of', 'erased_at', 'name'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', party.company_id)
            .executeTakeFirst();
          if (company && company.kind === 'organization' && company.duplicate_of === null && company.erased_at === null && company.name !== ERASED_PARTY_NAME) {
            partyId = company.id;
          } else if (dealId) {
            partyId = null;
          }
        } else if (dealId) {
          partyId = null;
        }
      }
    }

    const safeFilename = plainLine(input.sourceFilename, 300) || 'partner-deck';
    const stampIso = ctx.now.toISOString();
    const resolvedPublicVerified: CrmDossierPublicVerified = {
      mst: input.publicVerified.mst
        ? { ...input.publicVerified.mst, checkedAt: input.publicVerified.mst.checkedAt ?? stampIso }
        : null,
      website: input.publicVerified.website
        ? { ...input.publicVerified.website, probedAt: input.publicVerified.website.probedAt ?? stampIso }
        : null,
      mcpResearch: input.publicVerified.mcpResearch,
    };
    const id = randomUUID();
    const row = await ctx.trx
      .insertInto('ludy_crm.company_dossier')
      .values({
        org_id: ctx.orgId,
        id,
        party_id: partyId,
        deal_id: dealId,
        source_file_id: input.sourceFileId ?? null,
        source_filename: safeFilename,
        status: input.status,
        deck_claims: JSON.stringify(input.deckClaims),
        public_verified: JSON.stringify(resolvedPublicVerified),
        unverified_and_questions: JSON.stringify(input.unverifiedAndQuestions),
        created_by_user_id: userId,
      })
      .returning([
        'id',
        'party_id',
        'deal_id',
        'source_file_id',
        'source_filename',
        'status',
        'deck_claims',
        'public_verified',
        'unverified_and_questions',
        'created_by_user_id',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    if (input.requestExternalResearch && input.status === 'ready') {
      const requestedOn = vietnamToday(ctx.now);
      await ctx.emit('crm.dossier_requested', { dossierId: row.id, requestedOn });
    }

    const claimsCount = input.deckClaims.claims.length;
    const hasMst = input.publicVerified.mst !== null;
    const hasPublicSite = input.publicVerified.website !== null;
    ctx.audit({
      dossierId: row.id,
      partyId,
      dealId,
      status: row.status,
      claimsCount,
      hasMst,
      hasPublicSite,
      requestExternalResearch: input.requestExternalResearch,
    });
    // Return only the new dossier ID so ludy_kernel.idempotency_key.response never retains a PII snapshot (#9552).
    return { id: row.id };
  },
});

async function assertDossierNotErased(
  trx: CommandContext['trx'],
  orgId: string,
  dossier: { source_filename: string; party_id: string | null; deal_id: string | null },
): Promise<void> {
  if (dossier.source_filename === ERASED_TEXT_MARK) {
    throw new DomainError('DOSSIER_NOT_FOUND', 404, 'Không tìm thấy hồ sơ đối tác này');
  }
  const partyIdsToCheck: string[] = [];
  if (dossier.party_id) {
    partyIdsToCheck.push(dossier.party_id);
  }
  if (dossier.deal_id) {
    const deal = await trx
      .selectFrom('ludy_crm.deal')
      .select(['party_id'])
      .where('org_id', '=', orgId)
      .where('id', '=', dossier.deal_id)
      .executeTakeFirst();
    if (deal?.party_id) {
      partyIdsToCheck.push(deal.party_id);
    }
  }
  if (partyIdsToCheck.length > 0) {
    const parties = await trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'erased_at', 'name'])
      .where('org_id', '=', orgId)
      .where('id', 'in', [...new Set(partyIdsToCheck)])
      .execute();
    if (parties.some((p) => p.erased_at !== null || p.name === ERASED_PARTY_NAME)) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty hợp lệ');
    }
  }
}

export const companyDossierRequestResearch = defineCommand({
  name: 'crm.dossier.request_research',
  input: zCrmDossierRequestResearchInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'crm.company_dossier', id: input.dossierId }),
  handler: async (ctx, input): Promise<CrmDossierRequestResearchOutput> => {
    userOf(ctx.actor);
    if (ctx.actor.type === 'user' && ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới yêu cầu nghiên cứu sâu qua MCP');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_crm.company_dossier')
      .select(['id', 'party_id', 'deal_id', 'source_filename', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.dossierId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('DOSSIER_NOT_FOUND', 404, 'Không tìm thấy hồ sơ đối tác này');
    }
    await assertDossierNotErased(ctx.trx, ctx.orgId, existing);
    if (existing.status !== 'ready') {
      throw new DomainError('DOSSIER_NOT_READY', 409, 'Hồ sơ đối tác chưa sẵn sàng để gửi yêu cầu nghiên cứu sâu');
    }
    const requestedOn = vietnamToday(ctx.now);
    await ctx.emit('crm.dossier_requested', { dossierId: existing.id, requestedOn });
    ctx.audit({ dossierId: existing.id, requestedOn });
    return { dossierId: existing.id, requested: true, requestedOn };
  },
});

export const companyDossierApplyToCompany = defineCommand({
  name: 'crm.dossier.apply_to_company',
  input: zCrmDossierApplyToCompanyInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'crm.company_dossier', id: input.dossierId }),
  handler: async (ctx, input): Promise<CrmDossierApplyToCompanyOutput> => {
    userOf(ctx.actor);
    if (ctx.actor.type === 'user' && ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới được phê duyệt áp dụng dữ liệu vào thẻ Công ty');
    }

    const dossierRow = await ctx.trx
      .selectFrom('ludy_crm.company_dossier')
      .select([
        'id',
        'party_id',
        'deal_id',
        'source_file_id',
        'source_filename',
        'status',
        'deck_claims',
        'public_verified',
        'unverified_and_questions',
        'created_by_user_id',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.dossierId)
      .executeTakeFirst();
    if (!dossierRow) {
      throw new DomainError('DOSSIER_NOT_FOUND', 404, 'Không tìm thấy hồ sơ đối tác này');
    }
    const dossier = parseDossierRow(dossierRow);

    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name', 'kind', 'tax_code', 'website', 'address', 'verified_at', 'version', 'duplicate_of', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.partyId)
      .executeTakeFirst();
    if (!party || party.duplicate_of !== null || party.erased_at !== null || party.name === ERASED_PARTY_NAME) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy công ty cần cập nhật');
    }
    if (party.kind !== 'organization') {
      throw new DomainError('DOSSIER_TARGET_NOT_COMPANY', 422, 'Chỉ áp dụng hồ sơ đối tác vào thẻ Công ty');
    }

    // Verify input.partyId belongs to this dossier (direct party link, person's company link, or linked deal's company).
    const allowedCompanyIds = new Set<string>();
    if (dossier.partyId) {
      if (dossier.partyId === party.id) {
        allowedCompanyIds.add(dossier.partyId);
      } else {
        const linkedParty = await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'kind', 'company_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', dossier.partyId)
          .executeTakeFirst();
        if (linkedParty?.kind === 'organization') allowedCompanyIds.add(linkedParty.id);
        if (linkedParty?.kind === 'person' && linkedParty.company_id) allowedCompanyIds.add(linkedParty.company_id);
      }
    }
    if (dossier.dealId && !allowedCompanyIds.has(party.id)) {
      const linkedDeal = await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select(['party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', dossier.dealId)
        .executeTakeFirst();
      if (linkedDeal?.party_id) {
        const dealParty = await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'kind', 'company_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', linkedDeal.party_id)
          .executeTakeFirst();
        if (dealParty?.kind === 'organization') allowedCompanyIds.add(dealParty.id);
        if (dealParty?.kind === 'person' && dealParty.company_id) allowedCompanyIds.add(dealParty.company_id);
      }
    }
    if (!allowedCompanyIds.has(party.id)) {
      throw new DomainError('DOSSIER_TARGET_MISMATCH', 409, 'Hồ sơ đối tác này không thuộc công ty đang chọn');
    }

    const uniqueFields = [...new Set<CrmDossierApplyField>(input.fields)];
    const applyItems: Array<{
      partyId: string;
      expectedVersion: number;
      field: CrmDossierApplyField;
      value: string;
      source: EnrichmentSource;
      confirmOverwriteVerified: boolean;
    }> = [];
    const skippedVerifiedFields: CrmDossierApplyField[] = [];

    for (const field of uniqueFields) {
      let value: string | null = null;
      let source: EnrichmentSource | null = null;
      if (field === 'tax_code') {
        if (dossier.publicVerified.mst?.status === 'verified') {
          value = dossier.publicVerified.mst.taxCode;
          source = 'vietnam_mst_lookup';
        } else if (
          (dossier.publicVerified.mst === null || dossier.publicVerified.mst.status === 'disabled') &&
          dossier.deckClaims.identifiers.taxCodes[0]
        ) {
          // Only fall back to deck tax code when registry lookup did not run or is disabled; never override not_found/household_skipped/error.
          value = dossier.deckClaims.identifiers.taxCodes[0].value;
          source = 'company_tax_code';
        }
      } else if (field === 'address') {
        // Only apply address when confirmed from official Vietnam MST registry (never unverified deck text).
        if (dossier.publicVerified.mst?.status === 'verified' && dossier.publicVerified.mst.address) {
          value = dossier.publicVerified.mst.address;
          source = 'vietnam_mst_lookup';
        }
      } else if (field === 'website') {
        if (dossier.publicVerified.website?.status === 'reachable' && dossier.publicVerified.website.normalizedUrl) {
          value = dossier.publicVerified.website.normalizedUrl;
          source = 'public_website';
        } else if (dossier.publicVerified.website === null && dossier.deckClaims.identifiers.websites[0]) {
          // Only fall back to deck website when no probe ran; never apply an unreachable/blocked website.
          value = dossier.deckClaims.identifiers.websites[0].url;
          source = 'company_domain';
        }
      }
      if (!value || !source) continue;

      const existing =
        field === 'tax_code' ? party.tax_code : field === 'address' ? party.address : party.website;
      const hasExisting = existing !== null && existing.trim() !== '';
      // crm.enrichment.apply enforces tax-code immutability once populated (PARTY_TAX_CODE_LOCKED); skip safely instead of rolling back other fields.
      if (field === 'tax_code' && hasExisting) {
        if (existing.trim() !== value.trim()) {
          skippedVerifiedFields.push(field);
        }
        continue;
      }
      if (party.verified_at !== null && hasExisting && !input.confirmOverwriteVerified) {
        skippedVerifiedFields.push(field);
        continue;
      }

      applyItems.push({
        partyId: party.id,
        expectedVersion: party.version,
        field,
        value,
        source,
        confirmOverwriteVerified: input.confirmOverwriteVerified,
      });
    }

    let appliedFields: CrmDossierApplyField[] = [];
    let partyVersion = party.version;
    if (applyItems.length > 0) {
      const applied = await ctx.run<CrmEnrichmentApplyOutput>('crm.enrichment.apply', { items: applyItems });
      const updated = applied.updatedParties.find((u) => u.partyId === party.id);
      if (updated) {
        partyVersion = updated.version;
        appliedFields = updated.appliedFields.filter(
          (f): f is CrmDossierApplyField => f === 'tax_code' || f === 'website' || f === 'address',
        );
      }
    }

    ctx.audit({
      dossierId: dossier.id,
      partyId: party.id,
      appliedFields,
      skippedVerifiedFields,
    });

    return {
      dossierId: dossier.id,
      partyId: party.id,
      appliedFields,
      skippedVerifiedFields,
      partyVersion,
    };
  },
});

export interface CrmDossierWakeTargetsResult {
  dossierId: string;
  requestedOn: string;
  grants: string[];
  dropped: boolean;
}

const zCompanyDossierWakeTargetsInput = z.strictObject({
  eventId: zId,
  now: z.iso.datetime({ offset: true }),
});

/** System worker command resolving active company grants for zero-PII engage.dossier_requested wake delivery. */
export const companyDossierWakeTargets = defineCommand({
  name: 'crm.dossier.wake_targets',
  input: zCompanyDossierWakeTargetsInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<CrmDossierWakeTargetsResult | null> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới tìm quyền kết nối cho báo thức hồ sơ đối tác');
    }
    const event = await ctx.trx
      .selectFrom('ludy_kernel.outbox_event')
      .select(['type', 'payload', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventId)
      .executeTakeFirst();
    if (!event || event.type !== CRM_DOSSIER_REQUESTED_EVENT) return null;
    const payload = zCrmDossierRequestedEventPayload.parse(event.payload);
    const stale = Date.parse(input.now) - event.created_at.getTime() > DOSSIER_WAKE_MAX_AGE_MS;

    const dossierExists = stale
      ? false
      : (await ctx.trx
          .selectFrom('ludy_crm.company_dossier')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', payload.dossierId)
          .executeTakeFirst()) !== undefined;

    const grants =
      stale || !dossierExists
        ? []
        : (
            await sql<{ grant_id: string }>`
              SELECT grant_id FROM ludy_kernel.mcp_wake_company_targets(${ctx.orgId}::uuid, ${DOSSIER_WAKE_GRANTS_MAX}::int)
            `.execute(ctx.trx)
          ).rows.map((r) => r.grant_id);

    ctx.audit({
      eventId: input.eventId,
      dossierId: payload.dossierId,
      dropped: stale || !dossierExists,
      grants: grants.length,
    });

    return {
      dossierId: payload.dossierId,
      requestedOn: payload.requestedOn,
      grants,
      dropped: stale || !dossierExists,
    };
  },
});

function requireCompanyEngageGrant(ctx: QueryContext | CommandContext): string {
  const grant = requireMcpGrant(ctx);
  if (grant.kind === 'member' || !grant.scopes.includes('ludy.engage.write')) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ quyền kết nối công ty có phạm vi ludy.engage.write mới truy cập được hồ sơ đối tác', {
      rule: 'mcp_scope',
    });
  }
  return grant.grantId;
}

/**
 * Vendor-neutral MCP read for external research coworkers woken by engage.dossier_requested.
 * Returns only company identifiers, verified legal name/domain, and unverified gap codes (tainted: true, zero personal PII).
 */
export const mcpDossierGet = defineQuery({
  name: 'crm.mcp.dossier_get',
  input: zCrmMcpDossierGetInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<CrmMcpDossierGetOutput> => {
    requireCompanyEngageGrant(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_crm.company_dossier')
      .select([
        'id',
        'party_id',
        'deal_id',
        'source_file_id',
        'source_filename',
        'status',
        'deck_claims',
        'public_verified',
        'unverified_and_questions',
        'created_by_user_id',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.dossierId)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('DOSSIER_NOT_FOUND', 404, 'Không tìm thấy hồ sơ đối tác này');
    }
    const dossier = parseDossierRow(row);
    return {
      dossierId: dossier.id,
      partyId: dossier.partyId,
      dealId: dossier.dealId,
      status: dossier.status,
      detectedCompanyName:
        dossier.deckClaims.detectedCompanyName && isSafePublicCompanyName(dossier.deckClaims.detectedCompanyName)
          ? plainLine(dossier.deckClaims.detectedCompanyName, 200) || null
          : null,
      taxCodes: dossier.deckClaims.identifiers.taxCodes.map((t) => t.value),
      websites: dossier.deckClaims.identifiers.websites.map((w) => w.url),
      verifiedLegalName: dossier.publicVerified.mst?.legalName
        ? plainLine(dossier.publicVerified.mst.legalName, 500) || null
        : null,
      verifiedDomain:
        dossier.publicVerified.website?.status === 'reachable' ? dossier.publicVerified.website.domain || null : null,
      unverifiedGapCodes: dossier.unverifiedAndQuestions.gaps.map((g) => g.code),
      attachedResearchCount: dossier.publicVerified.mcpResearch.length,
      tainted: true,
    };
  },
});

/**
 * Vendor-neutral MCP write tool (`crm.dossier.attach_research`) for any connected external MCP research coworker.
 * Runs inside sealed mcp_engage_write context, strictly appends cited public research entries stamped with
 * tainted: true, actorOrigin: 'mcp', and the caller's sealed grantId. Never modifies CRM party records directly.
 */
export const mcpDossierAttachResearch = defineCommand({
  name: 'crm.dossier.attach_research',
  input: zCrmDossierAttachResearchInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: GRANTORS,
  mcp: { scope: 'ludy.engage.write' },
  target: (input) => ({ type: 'crm.company_dossier', id: input.dossierId }),
  handler: async (ctx, input): Promise<CrmDossierAttachResearchOutput> => {
    const grantId = requireCompanyEngageGrant(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_crm.company_dossier')
      .select(['id', 'party_id', 'deal_id', 'source_filename', 'public_verified'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.dossierId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('DOSSIER_NOT_FOUND', 404, 'Không tìm thấy hồ sơ đối tác này');
    }
    await assertDossierNotErased(ctx.trx, ctx.orgId, row);

    const parsedPub = zCrmDossierPublicVerified.safeParse(row.public_verified);
    const currentPub: CrmDossierPublicVerified = parsedPub.success ? parsedPub.data : defaultPublicVerified();
    const existingResearch = currentPub.mcpResearch;

    if (existingResearch.length + input.findings.length > CRM_DOSSIER_MCP_RESEARCH_MAX) {
      throw new DomainError(
        'DOSSIER_RESEARCH_LIMIT',
        422,
        `Hồ sơ đã đạt giới hạn tối đa ${CRM_DOSSIER_MCP_RESEARCH_MAX} nguồn nghiên cứu bên ngoài`,
      );
    }

    const attachedAt = ctx.now.toISOString();
    const newEntries: CrmDossierMcpResearchEntry[] = input.findings.map((finding) => {
      const safeUrl = normalizePublicHttpsCitationUrl(finding.sourceUrl);
      if (!safeUrl) {
        throw new DomainError('DOSSIER_SOURCE_URL_INVALID', 422, 'Liên kết nguồn nghiên cứu phải là URL HTTPS công khai hợp lệ');
      }
      const title = plainLine(finding.title, 300);
      const summary = plainLine(finding.summary, 1000);
      const sourceName = plainLine(finding.sourceName, 120);
      if (!title || !summary || !sourceName) {
        throw new DomainError('DOSSIER_RESEARCH_INVALID', 422, 'Tiêu đề, tóm tắt và tên nguồn không được để trống');
      }
      return {
        id: randomUUID(),
        category: finding.category,
        title,
        summary,
        sourceUrl: safeUrl,
        sourceName,
        publishedOn: finding.publishedOn ?? null,
        attachedAt,
        actorOrigin: 'mcp',
        grantId,
        tainted: true,
      };
    });

    const nextPublicVerified: CrmDossierPublicVerified = {
      ...currentPub,
      mcpResearch: [...existingResearch, ...newEntries],
    };

    await ctx.trx
      .updateTable('ludy_crm.company_dossier')
      .set({
        public_verified: JSON.stringify(nextPublicVerified),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({
      dossierId: row.id,
      attachedCount: newEntries.length,
      totalResearchCount: nextPublicVerified.mcpResearch.length,
      categories: [...new Set(newEntries.map((e) => e.category))],
    });

    return {
      dossierId: row.id,
      attachedCount: newEntries.length,
      totalResearchCount: nextPublicVerified.mcpResearch.length,
      tainted: true,
      actorOrigin: 'mcp',
    };
  },
});

export const companyDossierCommands = [
  companyDossierCreate,
  companyDossierRequestResearch,
  companyDossierApplyToCompany,
  companyDossierWakeTargets,
];
export const companyDossierQueries = [
  companyDossierAccess,
  companyDossierList,
  companyDossierGet,
  mcpDossierGet,
];
