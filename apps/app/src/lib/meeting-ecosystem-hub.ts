// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic signal detection and draft-payload helpers for the Post-Meeting Cross-App Ecosystem Hub:
// Quotes, Sign Starter Contracts, Linked Project Tasks, and CRM Care Activities.
// 100% AI-off compatible, ADR-0047 reader-scoped, and safe against unsafe Unicode control/BiDi characters.
import {
  CRM_ACTIVITY_NEXT_STEP_MAX,
  CRM_ACTIVITY_SUMMARY_MAX,
  CRM_ACTIVITY_TITLE_MAX,
  ITEM_TITLE_MAX,
  QUOTE_TEXT_MAX,
  zDealAmount,
  type ActionItemView,
  type MeetingLink,
  type MeetingOfTarget,
  type MeetingResults,
  type SignStarterTemplateKind,
} from '@ludy/kernel-contract';
import { parseDealAmountInput } from './deal-board.ts';
import {
  evaluateDealMeetingRisk,
  extractMeetingPaymentPromises,
  toVietnamCalendarDay,
  type DealMeetingRiskResult,
  type DealRiskMeetingSnapshot,
  type DealRiskSnapshot,
  type PaymentPromiseExtractionResult,
} from './meeting-deal-finance-bridge.ts';
import type { SignCrmAutofillContact } from './sign-crm-autofill.ts';

export const ECOSYSTEM_HUB_CARD_ORDER = [
  'quote',
  'contract',
  'project_tasks',
  'crm_care',
  'finance_payment_promise',
] as const;
export type EcosystemHubCardId = (typeof ECOSYSTEM_HUB_CARD_ORDER)[number];

export interface EcosystemHubModules {
  crm: boolean;
  sign: boolean;
  projects: boolean;
  finance?: boolean | undefined;
}

export interface VisibleMeetingEcosystemContext {
  summary: string;
  decisions: readonly string[];
  publishedSummary: string;
  publishedDecisions: readonly string[];
  publishedActionItems: readonly ActionItemView[];
  syncableActionItems: readonly ActionItemView[];
  allVisibleActionItems: readonly ActionItemView[];
}

export interface CrmCarePartyOption {
  id: string;
  label: string;
}

export interface LinkedMeetingEcosystemTargets {
  deal: MeetingLink | null;
  project: MeetingLink | null;
  parties: readonly MeetingLink[];
}

export interface EcosystemHubCardModel {
  id: EcosystemHubCardId;
  recommended: boolean;
  matchedSignals: readonly string[];
}

export interface MeetingEcosystemHubModel {
  canWrite: boolean;
  modules: EcosystemHubModules;
  targets: LinkedMeetingEcosystemTargets;
  context: VisibleMeetingEcosystemContext;
  cards: readonly EcosystemHubCardModel[];
  matchedContractKind: SignStarterTemplateKind;
  contractSignalMatched: boolean;
  publishedQuoteNotesSuggestion: string;
  crmCarePrefill: CrmCareActivityPrefill;
  paymentPromises: PaymentPromiseExtractionResult;
  dealRisk: DealMeetingRiskResult | null;
  isEmpty: boolean;
}

export interface MeetingEcosystemHubInput {
  title: string;
  results: MeetingResults | undefined;
  links: readonly MeetingLink[];
  isRecorder: boolean;
  role: string | null | undefined;
  modules: EcosystemHubModules;
  meetingOccurredAt?: string | null | undefined;
  linkedDeal?: DealRiskSnapshot | null | undefined;
  /** Optional cached `meetings.links.byTarget` rows for the linked deal so latest-meeting and openItems stay in exact parity with the Deal banner. */
  linkedDealMeetings?: readonly MeetingOfTarget[] | null | undefined;
  now?: Date | undefined;
}

export interface CrmCareActivityPrefill {
  title: string;
  summary: string;
  nextStepText: string;
  nextStepDueOn: string;
}

const LINE_BREAK_OR_SPACE_CTRL_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/gu;
const UNSAFE_DISPLAY_RE =
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,6}\u{E007F})|((?!\u200D)\p{Cf}|(?<!\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)\u200D|\u200D(?!\p{Extended_Pictographic})|\p{Cc}|\p{Cs}|[\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]|\u034F)/gu;
const VARIATION_SELECTORS_RE = /[\uFE00-\uFE0F]/gu;
const WHITESPACE_RUN_RE = /\s+/gu;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const PROJECT_TASK_TITLE_MAX_CHARS = ITEM_TITLE_MAX;
export const DEAL_TITLE_MAX_CHARS = 200;
export const CARE_SUMMARY_PREVIEW_MAX_CHARS = 1500;
export const PROJECT_TASK_LOOKUP_MAX = 200;

function sliceByCodePoints(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  const limit = Math.floor(maxChars);
  if (text.length <= limit) return text;
  let out = '';
  let count = 0;
  for (const ch of text) {
    if (count >= limit || out.length + ch.length > limit) break;
    out += ch;
    count += 1;
  }
  return out.trimEnd();
}

/**
 * Strips C0/C1 control characters, lone surrogates, BiDi/invisible format marks, and NUL bytes
 * for safe plain-text display and API submission across Quotes, Contracts, Tasks, and CRM Activities.
 */
export function sanitizeEcosystemText(raw: string | null | undefined, maxChars?: number): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw
    .replace(LINE_BREAK_OR_SPACE_CTRL_RE, ' ')
    .replace(UNSAFE_DISPLAY_RE, (_match, emojiTagSeq: string | undefined) => emojiTagSeq ?? '')
    .normalize('NFC')
    .replace(WHITESPACE_RUN_RE, ' ')
    .trim();
  if (cleaned.replace(VARIATION_SELECTORS_RE, '').trim() === '') return '';
  return maxChars !== undefined ? sliceByCodePoints(cleaned, maxChars) : cleaned;
}

/**
 * Sanitizes multi-line text (e.g. CRM care summary or quote notes) while keeping intentional line breaks
 * and stripping unsafe control/BiDi/format characters and NUL bytes.
 */
export function sanitizeEcosystemMultiline(raw: string | null | undefined, maxChars?: number): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) =>
      line
        .replace(/\t+/gu, ' ')
        .replace(UNSAFE_DISPLAY_RE, (_match, emojiTagSeq: string | undefined) => emojiTagSeq ?? '')
        .normalize('NFC')
        .replace(/[^\S\n]+/gu, ' ')
        .trim(),
    )
    .filter((line) => line.replace(VARIATION_SELECTORS_RE, '').trim() !== '');
  const joined = lines.join('\n').trim();
  if (joined === '') return '';
  return maxChars !== undefined ? sliceByCodePoints(joined, maxChars) : joined;
}

/** Safely reads installed modules without throwing in SSR or partial unit test harnesses. */
export function safeReadInstalledModules(reader: () => readonly string[]): EcosystemHubModules {
  try {
    const list = reader();
    if (!Array.isArray(list)) {
      return { crm: false, sign: false, projects: false };
    }
    const base: EcosystemHubModules = {
      crm: list.includes('crm'),
      sign: list.includes('sign'),
      projects: list.includes('projects'),
    };
    if (list.includes('finance')) {
      base.finance = true;
    }
    return base;
  } catch {
    return { crm: false, sign: false, projects: false };
  }
}

export function canWriteEcosystemHub(role: string | null | undefined): boolean {
  return typeof role === 'string' && role.trim() !== '' && role !== 'viewer';
}

/** Extracts caller-visible meeting context strictly honoring ADR-0047 draft/published visibility boundaries. */
export function selectVisibleMeetingEcosystemContext(
  results: MeetingResults | undefined,
  isRecorder: boolean,
): VisibleMeetingEcosystemContext {
  if (!results) {
    return {
      summary: '',
      decisions: [],
      publishedSummary: '',
      publishedDecisions: [],
      publishedActionItems: [],
      syncableActionItems: [],
      allVisibleActionItems: [],
    };
  }

  const publishedSummary = sanitizeEcosystemMultiline(results.published?.summary ?? '');
  const publishedDecisions = (results.published?.decisions ?? [])
    .map((d) => sanitizeEcosystemText(d))
    .filter((d) => d !== '');

  const activeResult = results.published ?? (isRecorder ? results.draft : null);
  const summary = sanitizeEcosystemMultiline(activeResult?.summary ?? '');
  const decisions = (activeResult?.decisions ?? [])
    .map((d) => sanitizeEcosystemText(d))
    .filter((d) => d !== '');

  const allVisibleActionItems = results.items.filter((item) => {
    if (item.status === 'dismissed') return false;
    if (isRecorder) return true;
    return item.stage === 'published';
  });

  const publishedActionItems = allVisibleActionItems.filter((item) => item.stage === 'published');

  // Sync to Project Board only lists caller-visible published or already-accepted action items,
  // ensuring unpublished private recorder drafts are never copied onto a shared project board.
  const syncableActionItems = allVisibleActionItems.filter((item) => {
    if (item.stage === 'published') return true;
    return isRecorder && item.status === 'accepted';
  });

  return {
    summary,
    decisions,
    publishedSummary,
    publishedDecisions,
    publishedActionItems,
    syncableActionItems,
    allVisibleActionItems,
  };
}

export function extractLinkedTargets(links: readonly MeetingLink[]): LinkedMeetingEcosystemTargets {
  let deal: MeetingLink | null = null;
  let project: MeetingLink | null = null;
  const parties: MeetingLink[] = [];
  const seenPartyIds = new Set<string>();

  for (const link of links) {
    if (link.kind === 'deal' && deal === null) {
      deal = link;
    } else if (link.kind === 'project' && project === null) {
      project = link;
    } else if (link.kind === 'party' && !seenPartyIds.has(link.targetId)) {
      seenPartyIds.add(link.targetId);
      parties.push(link);
    }
  }

  return { deal, project, parties };
}

/** Normalizes Vietnamese/English text to lowercase ASCII for deterministic keyword signal matching. */
export function normalizeSignalCorpus(raw: string): string {
  return raw
    .replace(/Đ/g, 'D')
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const QUOTE_SIGNAL_PATTERNS: readonly RegExp[] = [
  /\bbao gia\b/,
  /\bbang gia\b/,
  /\bchao gia\b/,
  /\bdu toan\b/,
  /\bdon gia\b/,
  /\bchiet khau\b/,
  /\bbao phi\b/,
  /\bde xuat gia\b/,
  /\bchi phi\b/,
  /\bquotes?\b/,
  /\bquotations?\b/,
  /\bpricing\b/,
  /\bprice list\b/,
  /\bproposal\b/,
  /\bestimate\b/,
  /\bdiscount\b/,
];

interface ContractKindRule {
  kind: SignStarterTemplateKind;
  patterns: readonly RegExp[];
}

// Specific Vietnam SME starter contract types are tested before generic service_agreement fallback.
const CONTRACT_KIND_RULES: readonly ContractKindRule[] = [
  {
    kind: 'combined_acceptance_liquidation',
    patterns: [
      /\bnghiem thu\s*(?:va|&|kiem)\s*thanh ly\b/,
      /\bthanh ly\s*(?:va|&|kiem)\s*nghiem thu\b/,
      /\bnghiem thu thanh ly\b/,
      /\bcombined acceptance\b/,
      /\bacceptance\s*(?:and|&)\s*liquidation\b/,
    ],
  },
  {
    kind: 'liquidation_minutes',
    patterns: [
      /\bthanh ly\b/,
      /\bbien ban thanh ly\b/,
      /\bcham dut hop dong\b/,
      /\bket thuc hop dong\b/,
      /\bliquidation\b/,
      /\bcontract termination\b/,
      /\bsettlement minutes\b/,
    ],
  },
  {
    kind: 'acceptance_minutes',
    patterns: [
      /\bnghiem thu\b/,
      /\bbien ban nghiem thu\b/,
      /\bban giao\b/,
      /\bbien ban ban giao\b/,
      /\bacceptance\b/,
      /\bhandover\b/,
      /\bsign-?off\b/,
    ],
  },
  {
    kind: 'nda_mutual',
    patterns: [
      /\bnda\b/,
      /\bbao mat\b/,
      /\bthoa thuan bao mat\b/,
      /\bkhong tiet lo\b/,
      /\bconfidential(?:ity)?\b/,
      /\bnon-?disclosure\b/,
    ],
  },
  {
    kind: 'freelancer_contract',
    patterns: [
      /\bfreelancer\b/,
      /\bcong tac vien\b/,
      /\bctv\b/,
      /\bkhoan viec\b/,
      /\bthue ngoai\b/,
      /\bindependent contractor\b/,
      /\bcontractor agreement\b/,
    ],
  },
  {
    kind: 'office_house_lease',
    patterns: [
      /\bthue van phong\b/,
      /\bthue mat bang\b/,
      /\bthue nha\b(?! thau\b)/,
      /\bcho thue van phong\b/,
      /\boffice lease\b/,
      /\bhouse lease\b/,
      /\blease agreement\b/,
      /\brental agreement\b/,
      /\btenancy\b/,
    ],
  },
  {
    kind: 'goods_purchase',
    patterns: [
      /\bmua ban hang hoa\b/,
      /\bhop dong mua ban\b/,
      /\bmua ban thiet bi\b/,
      /\bcung cap hang hoa\b/,
      /\bgoods purchase\b/,
      /\bpurchase agreement\b/,
      /\bsale of goods\b/,
    ],
  },
  {
    kind: 'business_cooperation',
    patterns: [
      /\bhop tac kinh doanh\b/,
      /\bhop dong dai ly\b/,
      /\bdai ly phan phoi\b/,
      /\bnha phan phoi\b/,
      /\bbusiness cooperation\b/,
      /\bagency agreement\b/,
      /\bdistribution agreement\b/,
    ],
  },
  {
    kind: 'service_agreement',
    patterns: [
      /\bhop dong\b/,
      /\bphu luc\b/,
      /\bky ket\b/,
      /\bky so\b/,
      /\bthoa thuan dich vu\b/,
      /\bcontracts?\b/,
      /\bservice agreement\b/,
      /\bagreement\b/,
      /\bmsa\b/,
      /\bsow\b/,
      /\be-?sign\b/,
    ],
  },
];

const PROJECT_SIGNAL_PATTERNS: readonly RegExp[] = [
  /\bdu an\b/,
  /\btrien khai\b/,
  /\bgiao viec\b/,
  /\bcong viec\b/,
  /\btien do\b/,
  /\bmilestone\b/,
  /\bdeliverable\b/,
  /\bsprint\b/,
  /\bbacklog\b/,
  /\bproject board\b/,
  /\btask\b/,
];

const CRM_CARE_SIGNAL_PATTERNS: readonly RegExp[] = [
  /\bcham soc\b/,
  /\btheo doi\b/,
  /\bphan hoi\b/,
  /\bgia han\b/,
  /\bho tro\b/,
  /\bkhach hang\b/,
  /\btu van\b/,
  /\bkhao sat\b/,
  /\bcustomer care\b/,
  /\bfollow-?up\b/,
  /\bcheck-?in\b/,
  /\bonboarding\b/,
  /\brenewal\b/,
  /\bfeedback\b/,
  /\bsupport\b/,
];

function findMatchedPatterns(corpus: string, patterns: readonly RegExp[]): string[] {
  const hits: string[] = [];
  for (const re of patterns) {
    const m = re.exec(corpus);
    if (m && m[0]) {
      hits.push(m[0]);
    }
  }
  return hits;
}

export function matchStarterContractKind(corpus: string): {
  kind: SignStarterTemplateKind;
  matched: boolean;
  hits: readonly string[];
} {
  const normalized = normalizeSignalCorpus(corpus);
  if (!normalized) {
    return { kind: 'service_agreement', matched: false, hits: [] };
  }
  for (const rule of CONTRACT_KIND_RULES) {
    const hits = findMatchedPatterns(normalized, rule.patterns);
    if (hits.length > 0) {
      return { kind: rule.kind, matched: true, hits };
    }
  }
  return { kind: 'service_agreement', matched: false, hits: [] };
}

/**
 * Builds an opt-in customer-facing draft quote note suggestion strictly from PUBLISHED meeting results.
 * Never pulls unpublished recorder drafts so private notes cannot leak onto customer-facing quotes.
 */
export function buildDraftQuoteNotes(input: {
  publishedSummary: string;
  publishedDecisions: readonly string[];
}): string {
  const parts: string[] = [];
  const cleanSummary = sanitizeEcosystemMultiline(input.publishedSummary, 900);
  if (cleanSummary) {
    parts.push(cleanSummary);
  }
  if (input.publishedDecisions.length > 0) {
    const decisionLines = input.publishedDecisions
      .slice(0, 5)
      .map((d) => `- ${sanitizeEcosystemText(d, 200)}`)
      .filter((line) => line.length > 2);
    if (decisionLines.length > 0) {
      parts.push(decisionLines.join('\n'));
    }
  }
  return sanitizeEcosystemMultiline(parts.join('\n\n'), QUOTE_TEXT_MAX);
}

export function buildCrmCareActivityPrefill(input: {
  title: string;
  summary: string;
  decisions: readonly string[];
  actionItems: readonly ActionItemView[];
}): CrmCareActivityPrefill {
  const cleanTitle = sanitizeEcosystemText(input.title, CRM_ACTIVITY_TITLE_MAX);
  const summaryParts: string[] = [];
  const cleanSummary = sanitizeEcosystemMultiline(input.summary, CARE_SUMMARY_PREVIEW_MAX_CHARS);
  if (cleanSummary) {
    summaryParts.push(cleanSummary);
  }
  if (input.decisions.length > 0) {
    const lines = input.decisions
      .slice(0, 5)
      .map((d) => `- ${sanitizeEcosystemText(d, 240)}`)
      .filter((line) => line.length > 2);
    if (lines.length > 0) {
      summaryParts.push(lines.join('\n'));
    }
  }
  const summary = sanitizeEcosystemMultiline(summaryParts.join('\n\n'), CRM_ACTIVITY_SUMMARY_MAX);

  const nextAction = input.actionItems.find((item) => item.status !== 'dismissed' && sanitizeEcosystemText(item.title) !== '') ?? null;
  const nextStepText = nextAction ? sanitizeEcosystemText(nextAction.title, CRM_ACTIVITY_NEXT_STEP_MAX) : '';
  const nextStepDueOn = nextAction?.whenDate && dueDateToIsoDatetime(nextAction.whenDate) !== undefined ? nextAction.whenDate.trim() : '';

  return {
    title: cleanTitle,
    summary,
    nextStepText,
    nextStepDueOn,
  };
}

/**
 * Validates and normalizes Vietnamese (`15.000.000`, `1500,50`, `1.234,50`) and English (`15,000,000.50`)
 * deal amount strings using the shared deal-board parser and `zDealAmount`, with zero JS float arithmetic.
 */
export function normalizeDealAmountInput(raw: string): string | null {
  const parsed = parseDealAmountInput(raw);
  const checked = zDealAmount.safeParse(parsed);
  return checked.success ? checked.data : null;
}

/** Validates a real calendar `YYYY-MM-DD` date string (rejecting impossible dates such as `2026-02-30`). */
export function normalizeIsoDay(whenDate: string | null | undefined): string | null {
  if (typeof whenDate !== 'string') return null;
  const trimmed = whenDate.trim();
  if (!ISO_DAY_RE.test(trimmed)) return null;
  const [yStr, mStr, dStr] = trimmed.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    return null;
  }
  return trimmed;
}

/** Converts a valid timestamp string into a canonical ISO-8601 UTC datetime for `crm.activities.create.occurredAt`. */
export function normalizeIsoTimestamp(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  const normalized = trimmed.replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

/** Converts a YYYY-MM-DD local date into a valid ISO-8601 UTC datetime. */
export function dueDateToIsoDatetime(whenDate: string | null | undefined): string | undefined {
  const validDay = normalizeIsoDay(whenDate);
  if (!validDay) return undefined;
  // 10:00Z equals 17:00 Asia/Ho_Chi_Minh (end of business day in Vietnam).
  return `${validDay}T10:00:00.000Z`;
}

/**
 * Resolves CRM Care Activity contact choices, prioritizing the linked deal's customer first
 * so the form defaults to a valid `(partyId, dealId)` pair and never triggers 422 `ACTIVITY_DEAL_PARTY_MISMATCH`.
 */
export function resolveCrmCarePartyOptions(input: {
  dealParty: { id: string; name: string } | null | undefined;
  linkedParties: readonly MeetingLink[];
  fallbackLabel: string;
}): CrmCarePartyOption[] {
  const out: CrmCarePartyOption[] = [];
  const seen = new Set<string>();

  if (input.dealParty && input.dealParty.id) {
    seen.add(input.dealParty.id);
    out.push({
      id: input.dealParty.id,
      label: sanitizeEcosystemText(input.dealParty.name) || input.fallbackLabel,
    });
  }

  for (const link of input.linkedParties) {
    if (seen.has(link.targetId)) continue;
    seen.add(link.targetId);
    out.push({
      id: link.targetId,
      label: sanitizeEcosystemText(link.label) || input.fallbackLabel,
    });
  }

  return out;
}

/** Builds CRM contact options for `<ContractDrafterDialog>` from linked meeting parties + optional lazy lookups. */
export function buildContractCrmContacts(input: {
  linkedParties: readonly MeetingLink[];
  searchedParties?: ReadonlyArray<{ id: string; name: string; kind: 'organization' | 'person'; taxCode: string | null }> | undefined;
  dealParty?: { id: string; name: string } | null | undefined;
  fallbackLabel: string;
}): SignCrmAutofillContact[] {
  const searchedById = new Map<string, { id: string; name: string; kind: 'organization' | 'person'; taxCode: string | null }>();
  for (const p of input.searchedParties ?? []) {
    searchedById.set(p.id, p);
  }

  const out: SignCrmAutofillContact[] = [];
  const seen = new Set<string>();

  for (const link of input.linkedParties) {
    if (seen.has(link.targetId)) continue;
    seen.add(link.targetId);
    const enriched = searchedById.get(link.targetId);
    const name = sanitizeEcosystemText(enriched?.name ?? link.label) || input.fallbackLabel;
    out.push({
      id: link.targetId,
      name,
      ...(enriched?.kind ? { kind: enriched.kind } : {}),
      ...(enriched?.taxCode ? { taxCode: enriched.taxCode } : {}),
    });
  }

  if (input.dealParty && !seen.has(input.dealParty.id)) {
    seen.add(input.dealParty.id);
    const enriched = searchedById.get(input.dealParty.id);
    const name = sanitizeEcosystemText(enriched?.name ?? input.dealParty.name) || input.fallbackLabel;
    out.push({
      id: input.dealParty.id,
      name,
      ...(enriched?.kind ? { kind: enriched.kind } : {}),
      ...(enriched?.taxCode ? { taxCode: enriched.taxCode } : {}),
    });
  }

  return out;
}

/** Builds the complete deterministic Post-Meeting Ecosystem Hub view model with zero network or AI calls. */
export function buildMeetingEcosystemHubModel(input: MeetingEcosystemHubInput): MeetingEcosystemHubModel {
  const canWrite = canWriteEcosystemHub(input.role);
  const targets = extractLinkedTargets(input.links);
  const context = selectVisibleMeetingEcosystemContext(input.results, input.isRecorder);

  const corpusParts = [
    sanitizeEcosystemText(input.title),
    context.summary,
    ...context.decisions,
    ...context.allVisibleActionItems.map((item) => sanitizeEcosystemText(item.title)),
  ].filter(Boolean);
  const rawCorpus = corpusParts.join(' ');
  const normalizedCorpus = normalizeSignalCorpus(rawCorpus);

  const quoteHits = normalizedCorpus ? findMatchedPatterns(normalizedCorpus, QUOTE_SIGNAL_PATTERNS) : [];
  const contractMatch = matchStarterContractKind(rawCorpus);
  const projectHits = normalizedCorpus ? findMatchedPatterns(normalizedCorpus, PROJECT_SIGNAL_PATTERNS) : [];
  const careHits = normalizedCorpus ? findMatchedPatterns(normalizedCorpus, CRM_CARE_SIGNAL_PATTERNS) : [];

  const paymentPromises = extractMeetingPaymentPromises({
    results: input.results,
    isRecorder: input.isRecorder,
    referenceDay: toVietnamCalendarDay(input.meetingOccurredAt) ?? toVietnamCalendarDay(input.now) ?? undefined,
  });

  const fallbackOpenPublishedCount = context.publishedActionItems.filter(
    (item) => item.status === 'suggested' || (item.status === 'accepted' && item.taskId === null),
  ).length;
  // When cached server rows (`linkedDealMeetings`) are present, use the exact same openItems rule as DealMeetingStalledBanner
  // so both surfaces stay in parity (server openItems already counts open accepted tasks and drops completed ones).
  // Only when `linkedDealMeetings` is absent (no server task status available) do accepted items with a taskId suppress
  // a false "no next step" signal without issuing an extra RPC.
  const hasUnverifiedAcceptedTask = context.publishedActionItems.some(
    (item) => item.status === 'accepted' && item.taskId !== null,
  );
  // Require `input.results` to be loaded before evaluating deal risk so loading/failed/revoked states never emit false alerts.
  let evaluatedDealRisk: DealMeetingRiskResult | null = null;
  if (input.results !== undefined && input.modules.crm && targets.deal !== null && input.linkedDeal) {
    const currentMeetingId = input.results.meetingId ?? targets.deal.meetingId;
    const cachedList = input.linkedDealMeetings ?? [];
    const riskMeetings: DealRiskMeetingSnapshot[] = [];
    let sawCurrent = false;
    for (const row of cachedList) {
      if (row.meetingId === currentMeetingId) {
        sawCurrent = true;
        riskMeetings.push({
          meetingId: row.meetingId,
          title: row.title || input.title,
          startedAt: row.startedAt ?? input.meetingOccurredAt ?? null,
          openItems: row.openItems,
          decisions: row.decisions,
          publishedSummary: context.publishedSummary,
          publishedDecisions: context.publishedDecisions,
        });
      } else {
        riskMeetings.push({
          meetingId: row.meetingId,
          title: row.title,
          startedAt: row.startedAt ?? null,
          openItems: row.openItems,
          decisions: row.decisions,
        });
      }
    }
    if (!sawCurrent) {
      riskMeetings.push({
        meetingId: currentMeetingId,
        title: input.title,
        startedAt: input.meetingOccurredAt ?? null,
        openItems: fallbackOpenPublishedCount,
        decisions: context.publishedDecisions.length,
        hasConfirmedNextStep: hasUnverifiedAcceptedTask,
        publishedSummary: context.publishedSummary,
        publishedDecisions: context.publishedDecisions,
      });
    }
    evaluatedDealRisk = evaluateDealMeetingRisk({
      deal: input.linkedDeal,
      meetings: riskMeetings,
      now: input.now,
    });
  }
  const dealRisk = evaluatedDealRisk && evaluatedDealRisk.risk !== 'none' ? evaluatedDealRisk : null;

  const cards: EcosystemHubCardModel[] = [];

  if (canWrite) {
    const hasCrmRecord = targets.deal !== null || targets.parties.length > 0;

    if (input.modules.crm && hasCrmRecord) {
      cards.push({
        id: 'quote',
        recommended: quoteHits.length > 0,
        matchedSignals: quoteHits,
      });
    }

    if (input.modules.sign && (contractMatch.matched || hasCrmRecord || targets.project !== null)) {
      cards.push({
        id: 'contract',
        recommended: contractMatch.matched,
        matchedSignals: contractMatch.hits,
      });
    }

    if (input.modules.projects && targets.project !== null) {
      cards.push({
        id: 'project_tasks',
        recommended: context.syncableActionItems.length > 0 || projectHits.length > 0,
        matchedSignals: projectHits,
      });
    }

    if (input.modules.crm && hasCrmRecord) {
      cards.push({
        id: 'crm_care',
        recommended: careHits.length > 0 || context.summary !== '' || context.decisions.length > 0,
        matchedSignals: careHits,
      });
    }

    if (
      input.modules.finance === true &&
      (paymentPromises.promises.length > 0 || paymentPromises.hasUnpublishedDraftPromises)
    ) {
      cards.push({
        id: 'finance_payment_promise',
        recommended: paymentPromises.promises.length > 0,
        matchedSignals: paymentPromises.promises.map((p) => p.citedText),
      });
    }
  }

  // Sort recommended cards first while preserving deterministic canonical order within each tier.
  const orderIndex = (id: EcosystemHubCardId) => ECOSYSTEM_HUB_CARD_ORDER.indexOf(id);
  cards.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    return orderIndex(a.id) - orderIndex(b.id);
  });

  const publishedQuoteNotesSuggestion = buildDraftQuoteNotes({
    publishedSummary: context.publishedSummary,
    publishedDecisions: context.publishedDecisions,
  });

  // Prefill CRM Care strictly from published meeting content so unpublished private recorder drafts
  // are never silently copied into shared CRM customer/deal timelines.
  const crmCarePrefill = buildCrmCareActivityPrefill({
    title: input.title,
    summary: context.publishedSummary,
    decisions: context.publishedDecisions,
    actionItems: context.publishedActionItems,
  });

  return {
    canWrite,
    modules: input.modules,
    targets,
    context,
    cards,
    matchedContractKind: contractMatch.kind,
    contractSignalMatched: contractMatch.matched,
    publishedQuoteNotesSuggestion,
    crmCarePrefill,
    paymentPromises,
    dealRisk,
    isEmpty: cards.length === 0,
  };
}
