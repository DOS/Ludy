// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic quick-ask chips and Vy Drawer coordination for the Global Home inline Vy prompt bar (#4928).
// Keeps core workflows deterministic and preserves human approval for money, messages, and spend.
import {
  NOTE_KNOWLEDGE_QA_QUESTION_MAX,
  NOTE_KNOWLEDGE_QA_QUESTION_MIN,
  isTodayAnnotation,
  todayCount,
  type TodayApp,
  type TodayItem,
} from '@ludy/kernel-contract';
import type { Role } from './members.ts';

export type HomeVyChipId =
  | 'pendingApprovals'
  | 'planToday'
  | 'openTasks'
  | 'meetings'
  | 'askMeetings'
  | 'askNotes'
  | 'upcomingBookings'
  | 'socialInbox'
  | 'pendingEnvelopes'
  | 'sharedNotes';

export type HomeVyTarget =
  | '/$slug/inbox'
  | '/$slug/my-work'
  | '/$slug/tasks'
  | '/$slug/meetings'
  | '/$slug/bookings'
  | '/$slug/social/inbox'
  | '/$slug/sign/envelopes'
  | '/$slug/notes';

export interface HomeVySearch {
  readonly tool?: 'ask' | 'digest' | undefined;
  readonly askVy?: '1' | undefined;
  readonly askQ?: string | undefined;
}

export interface HomeVyChip {
  readonly id: HomeVyChipId;
  readonly to: HomeVyTarget;
  readonly search?: HomeVySearch | undefined;
}

export const HOME_VY_CHIPS_MAX = 3;

export const OPEN_VY_DRAWER_EVENT = 'ludy:open-vy-drawer';

export interface OpenVyDrawerDetail {
  readonly prompt?: string;
}

/** Dispatch an event handled by OrgLayout to open the global Vy quick drawer, optionally carrying a prompt. */
export function dispatchOpenVyDrawer(detail: OpenVyDrawerDetail = {}): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new CustomEvent<OpenVyDrawerDetail>(OPEN_VY_DRAWER_EVENT, { detail }));
}

/**
 * Build 2 to 3 deterministic quick-ask chips filtered by org `modules`, member `role`, and `canApproveFinance`.
 * Never offers disallowed write/approval paths to viewers or disabled modules.
 */
export function buildHomeVyChips(input: {
  modules: readonly string[];
  role: Role | undefined;
  canApproveFinance: boolean;
}): HomeVyChip[] {
  const { modules, role, canApproveFinance } = input;
  if (!role) return [];
  const has = (module: string) => modules.includes(module);
  const chips: HomeVyChip[] = [];
  const push = (chip: HomeVyChip) => {
    if (chips.length < HOME_VY_CHIPS_MAX && !chips.some((c) => c.id === chip.id)) {
      chips.push(chip);
    }
  };

  if (role === 'viewer') {
    if (has('notes')) push({ id: 'sharedNotes', to: '/$slug/notes' });
    push({ id: 'openTasks', to: '/$slug/tasks' });
    return chips;
  }

  if (has('finance') && canApproveFinance) {
    push({ id: 'pendingApprovals', to: '/$slug/inbox' });
  }
  if (has('notes')) {
    push({ id: 'planToday', to: '/$slug/my-work' });
  }
  push({ id: 'openTasks', to: '/$slug/tasks' });
  if (has('meetings')) {
    push({ id: 'meetings', to: '/$slug/meetings' });
  }
  if (has('crm')) {
    push({ id: 'upcomingBookings', to: '/$slug/bookings' });
  }
  if (has('social')) {
    push({ id: 'socialInbox', to: '/$slug/social/inbox' });
  }
  if (has('sign')) {
    push({ id: 'pendingEnvelopes', to: '/$slug/sign/envelopes' });
  }

  return chips;
}

function normalizePromptText(prompt: string): string {
  return prompt
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'D')
    .toLowerCase();
}

// Diacritic-exact Vietnamese "họp" never collides with "hộp" (inbox) or "hợp" (contract/summary).
const MEETING_DIACRITIC_RE = /(?<![\p{L}\p{N}_])họp(?![\p{L}\p{N}_])/u;
const NON_MEETING_HOP_DIACRITIC_RE = /(?<![\p{L}\p{N}_])h[ộợốớồờổởỗỡ]p(?![\p{L}\p{N}_])/gu;
const NON_MEETING_BAN_DIACRITIC_RE = /(?<![\p{L}\p{N}_])bạn(?![\p{L}\p{N}_])/gu;
const NON_MEETING_HOP_PHRASES_RE =
  /\b(?:(?:tong|phu|ket|tap|phoi|tich|hon|truong|to)\s+hop|hop\s+(?:dong|thu|tac|le|nhat|thanh|chat|quy|ly|qua|am|mau|giay))\b/g;
const MEETING_NORMALIZED_RE =
  /\b(cuoc hop|buoi hop|lich hop|phong hop|hop giao ban|hop tuan|hop nhom|hop doi|hop khach|hop du an|hop sang|hop chieu|hop toi|hop hom nay|hop hom qua|hop ngay mai|hop nhanh|co hop|sau hop|trong hop|tom tat hop|noi dung hop|hoi hop|tim hop|bien ban|ghi am|ban ghi(?!\s+chu\b)|quyet dinh cuoc hop|viec sau hop|meeting|meetings|minutes|transcript|transcripts|action item|action items|meeting decision|meeting decisions|meeting recording|recordings)\b/;
const BARE_HOP_RE = /^\s*hop\s*$/;

// Diacritic-exact "hỏi" avoids matching "cơ hội" (deal) or "hội thoại" (conversation) in unaccented prompts.
const ASK_DIACRITIC_RE = /(?<![\p{L}\p{N}_])hỏi(?![\p{L}\p{N}_])/u;
const ASK_NORMALIZED_RE =
  /\b(ask|search|find|query|lookup|look up|summarize|summary|recap|what|who|when|where|why|how|tim|tra cuu|xem lai|doc lai|tom tat|noi gi|ban gi|chot gi|thong nhat gi|cam ket gi|quyet dinh gi|co gi|la gi|hoi ve|hoi vy|hoi cuoc hop|hoi bien ban|cau hoi|ai phu trach|ai chiu trach nhiem|bao gio|khi nao|o dau|tai sao|vi sao|nhu the nao|the nao|co nhac|co de cap)\b/;

function sanitizeMeetingNormalized(rawLowerNfc: string): string {
  const withoutAccentedNonHop = rawLowerNfc
    .replace(NON_MEETING_HOP_DIACRITIC_RE, 'nonmeetinghop')
    .replace(NON_MEETING_BAN_DIACRITIC_RE, 'nonmeetingban');
  return normalizePromptText(withoutAccentedNonHop).replace(NON_MEETING_HOP_PHRASES_RE, 'nonmeetinghop');
}

function matchesMeetingPrompt(rawLowerNfc: string): boolean {
  const safeNormalized = sanitizeMeetingNormalized(rawLowerNfc);
  return MEETING_DIACRITIC_RE.test(rawLowerNfc) || MEETING_NORMALIZED_RE.test(safeNormalized) || BARE_HOP_RE.test(safeNormalized);
}

function matchesMeetingAskIntent(normalized: string, rawLowerNfc: string): boolean {
  return rawLowerNfc.includes('?') || ASK_DIACRITIC_RE.test(rawLowerNfc) || ASK_NORMALIZED_RE.test(normalized);
}

const PLAN_EXPLICIT_RE = /\b(ke hoach|plan|todo)\b/;
// Vietnamese and English SOP / internal Wiki keywords route directly to Notes @Vy Q&A with prompt prefill (#9589).
const SOP_WIKI_NORMALIZED_RE =
  /\b(quy trinh|sop|noi quy|chinh sach|wiki|so tay|huong dan noi bo|policy|policies|procedure|procedures|handbook|playbook)\b/;

interface TargetPatternRule {
  readonly chip: HomeVyChip | ((trimmedPrompt: string) => HomeVyChip);
  readonly apps: readonly TodayApp[];
  readonly isDomainSpecific?: true | undefined;
  readonly matches: (normalized: string, rawLowerNfc: string) => boolean;
  readonly eligible: (input: { modules: readonly string[]; role: Role; canApproveFinance: boolean }) => boolean;
}

const TARGET_PATTERNS: ReadonlyArray<TargetPatternRule> = [
  {
    chip: (trimmedPrompt) => {
      const askQ = trimmedPrompt.slice(0, NOTE_KNOWLEDGE_QA_QUESTION_MAX);
      return {
        id: 'askNotes',
        to: '/$slug/notes',
        search: {
          askVy: '1',
          ...(askQ.length >= NOTE_KNOWLEDGE_QA_QUESTION_MIN ? { askQ } : {}),
        },
      };
    },
    apps: ['notes'],
    isDomainSpecific: true,
    matches: (normalized) => SOP_WIKI_NORMALIZED_RE.test(normalized),
    eligible: ({ modules }) => modules.includes('notes'),
  },
  {
    chip: { id: 'pendingApprovals', to: '/$slug/inbox' },
    apps: ['finance'],
    isDomainSpecific: true,
    matches: (normalized) =>
      /\b(hoa don|chung tu|duyet|de xuat|thue|vat|cong no|131|331|dong tien|khoa so|bien lai|invoice|approval|proposal|tax|ledger|cashflow|cash|month-close|margin|overdue)\b/.test(
        normalized,
      ),
    eligible: ({ modules, canApproveFinance }) => modules.includes('finance') && canApproveFinance,
  },
  {
    chip: { id: 'askMeetings', to: '/$slug/meetings', search: { tool: 'ask' } },
    apps: ['meetings'],
    isDomainSpecific: true,
    matches: (normalized, rawLowerNfc) =>
      matchesMeetingPrompt(rawLowerNfc) && matchesMeetingAskIntent(normalized, rawLowerNfc),
    eligible: ({ modules, role }) => role !== 'viewer' && modules.includes('meetings'),
  },
  {
    chip: { id: 'meetings', to: '/$slug/meetings' },
    apps: ['meetings'],
    isDomainSpecific: true,
    matches: (normalized, rawLowerNfc) =>
      matchesMeetingPrompt(rawLowerNfc) && !matchesMeetingAskIntent(normalized, rawLowerNfc),
    eligible: ({ modules, role }) => role !== 'viewer' && modules.includes('meetings'),
  },
  {
    chip: { id: 'planToday', to: '/$slug/my-work' },
    apps: ['projects', 'notes'],
    matches: (normalized) => /\b(ke hoach|hom nay|tuan|plan|today|schedule|todo)\b/.test(normalized),
    eligible: ({ modules, role }) => role !== 'viewer' && modules.includes('notes'),
  },
  {
    chip: { id: 'openTasks', to: '/$slug/tasks' },
    apps: ['projects'],
    matches: (normalized) => /\b(viec|cong viec|task|nhom|du an|project)\b/.test(normalized),
    eligible: () => true,
  },
  {
    chip: { id: 'upcomingBookings', to: '/$slug/bookings' },
    apps: ['crm'],
    isDomainSpecific: true,
    matches: (normalized) => /\b(lich hen|khach hang|booking|crm|deal)\b/.test(normalized),
    eligible: ({ modules, role }) => role !== 'viewer' && modules.includes('crm'),
  },
  {
    chip: { id: 'socialInbox', to: '/$slug/social/inbox' },
    apps: ['conversations', 'social', 'ads'],
    isDomainSpecific: true,
    matches: (normalized) => /\b(tin nhan|hoi thoai|message|inbox|social|chat)\b/.test(normalized),
    eligible: ({ modules, role }) => role !== 'viewer' && modules.includes('social'),
  },
  {
    chip: { id: 'pendingEnvelopes', to: '/$slug/sign/envelopes' },
    apps: ['sign'],
    isDomainSpecific: true,
    matches: (normalized) => /\b(ky|hop dong|ho so ky|esign|sign|envelope)\b/.test(normalized),
    eligible: ({ modules, role }) => role !== 'viewer' && modules.includes('sign'),
  },
  {
    chip: { id: 'sharedNotes', to: '/$slug/notes' },
    apps: ['notes'],
    isDomainSpecific: true,
    matches: (normalized) => /\b(ghi chu|note|notes)\b/.test(normalized),
    eligible: ({ modules }) => modules.includes('notes'),
  },
];

/** Match a typed prompt deterministically against allowed destinations so the Vy drawer offers relevant next steps. */
export function matchHomeVyTargets(
  prompt: string,
  input: {
    modules: readonly string[];
    role: Role | undefined;
    canApproveFinance: boolean;
  },
): HomeVyChip[] {
  const { modules, role, canApproveFinance } = input;
  if (!role) return [];
  const trimmedPrompt = prompt.trim();
  const rawLowerNfc = prompt.normalize('NFC').toLowerCase();
  const normalized = normalizePromptText(prompt);
  const base = buildHomeVyChips(input);
  const matched: HomeVyChip[] = [];
  const add = (chip: HomeVyChip) => {
    if (!matched.some((c) => c.id === chip.id)) matched.push(chip);
  };

  for (const rule of TARGET_PATTERNS) {
    if (rule.matches(normalized, rawLowerNfc) && rule.eligible({ modules, role, canApproveFinance })) {
      const chip = typeof rule.chip === 'function' ? rule.chip(trimmedPrompt) : rule.chip;
      if (chip.id === 'sharedNotes' && matched.some((c) => c.id === 'askNotes')) continue;
      add(chip);
    }
  }

  const hasMeetingsChip = matched.some((c) => c.id === 'meetings' || c.id === 'askMeetings');
  const hasNotesChip = matched.some((c) => c.id === 'sharedNotes' || c.id === 'askNotes');
  for (const chip of base) {
    if (matched.length >= HOME_VY_CHIPS_MAX) break;
    if (hasMeetingsChip && chip.id === 'meetings') continue;
    if (hasNotesChip && chip.id === 'sharedNotes') continue;
    add(chip);
  }
  return matched.slice(0, HOME_VY_CHIPS_MAX);
}

/**
 * Count grounded, permission-scoped `Hôm nay cần bạn` items matching the submitted Vy prompt.
 * Never fabricates answers or reads unpermitted items.
 */
export function countMatchingTodayForPrompt(
  prompt: string,
  todayItems: readonly TodayItem[],
  input: {
    modules: readonly string[];
    role: Role | undefined;
    canApproveFinance: boolean;
  },
): number {
  const { modules, role, canApproveFinance } = input;
  if (!role) return 0;
  const rawLowerNfc = prompt.normalize('NFC').toLowerCase();
  const normalized = normalizePromptText(prompt);
  const matchedRules = TARGET_PATTERNS.filter(
    (rule) => rule.matches(normalized, rawLowerNfc) && rule.eligible({ modules, role, canApproveFinance }),
  );
  const hasDomainSpecific = matchedRules.some((rule) => rule.isDomainSpecific === true);
  const matchingApps = new Set<TodayApp>();
  for (const rule of matchedRules) {
    const chipId = typeof rule.chip === 'function' ? rule.chip('').id : rule.chip.id;
    // Avoid pulling unrelated `projects`/`notes` items into domain-specific prompts like "cuộc họp hôm nay".
    if (chipId === 'planToday' && hasDomainSpecific && !PLAN_EXPLICIT_RE.test(normalized)) continue;
    for (const app of rule.apps) matchingApps.add(app);
  }
  if (matchingApps.size === 0) return todayCount(todayItems);
  const scoped = todayItems.filter((item) => !isTodayAnnotation(item) && matchingApps.has(item.app));
  return todayCount(scoped);
}
