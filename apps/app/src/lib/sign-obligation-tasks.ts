// SPDX-License-Identifier: AGPL-3.0-only
// Pure task-mapping and deduplication helpers for eSign contract obligations (#8022, Slice 49).
import {
  TASK_CHECKLIST_STEP_MAX,
  TASK_CHECKLIST_STEPS_MAX,
  type SignObligationItemContract,
  type SignObligationRenewalListItem,
  type TaskChecklistStep,
} from '@ludy/kernel-contract';
import { taskDueFromDay } from './agents.ts';

export type SignObligationTaskLocale = 'vi' | 'en';

export interface SignObligationTaskInput {
  title: string;
  description: string;
  assigneePositionId: null;
  due?: string;
  checklist?: TaskChecklistStep[];
  idempotencyKey: string;
}

export interface BuildSingleMilestoneTaskParams {
  envelopeId: string;
  envelopeTitle: string;
  counterpartyName: string | null;
  milestone: Pick<SignObligationItemContract, 'id' | 'title' | 'dueDate' | 'quoteExcerpt' | 'pageNumber'>;
  slug: string;
  timeZone: string;
  locale: SignObligationTaskLocale;
}

const TASK_TITLE_MAX = 300;
const TASK_DESCRIPTION_MAX = 10_000;
const CLOSED_TASK_STATUSES = new Set(['done', 'cancelled']);
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function truncateText(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, Math.max(1, max - 3)).trimEnd()}...`;
}

function normalizeTaskTitle(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function fnv1a32(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Deterministic RFC-4122 v5-formatted UUID for idempotencyKey (passes z.uuid() without async crypto). */
function deterministicUuid(seed: string): string {
  const h1 = fnv1a32(`a:${seed}`, 0x811c9dc5);
  const h2 = fnv1a32(`b:${seed}`, 0x9e3779b9);
  const h3 = fnv1a32(`c:${seed}`, 0x85ebca6b);
  const h4 = fnv1a32(`d:${seed}`, 0xc2b2ae35);

  const p1 = h1.toString(16).padStart(8, '0');
  const p2 = ((h2 >>> 16) & 0xffff).toString(16).padStart(4, '0');
  const p3 = (0x5000 | (h2 & 0x0fff)).toString(16).padStart(4, '0');
  const p4 = (0x8000 | ((h3 >>> 16) & 0x3fff)).toString(16).padStart(4, '0');
  const p5 = ((h3 & 0xffff).toString(16).padStart(4, '0') + h4.toString(16).padStart(8, '0')).slice(0, 12);
  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}

function calendarDayDiff(targetDay: string, todayIso: string): number | null {
  if (!ISO_DAY_RE.test(targetDay) || !ISO_DAY_RE.test(todayIso)) return null;
  const targetMs = Date.parse(`${targetDay}T00:00:00.000Z`);
  const todayMs = Date.parse(`${todayIso}T00:00:00.000Z`);
  if (Number.isNaN(targetMs) || Number.isNaN(todayMs)) return null;
  return Math.round((targetMs - todayMs) / 86_400_000);
}

function pickEarliestActionableDay(entry: SignObligationRenewalListItem): string | null {
  const candidates = [
    entry.renewalNoticeDate,
    entry.nextObligationDueDate,
    entry.obligation.expiryDate,
  ].filter((d): d is string => typeof d === 'string' && ISO_DAY_RE.test(d.trim()));
  if (candidates.length === 0) return null;
  candidates.sort();
  return candidates[0] ?? null;
}

function envelopePath(slug: string, envelopeId: string): string {
  const cleanSlug = slug.trim();
  return cleanSlug ? `/o/${cleanSlug}/sign/envelopes/${envelopeId}` : `/sign/envelopes/${envelopeId}`;
}

/**
 * Build a core kernel task creation payload from a renewal/obligation radar entry.
 * Uses only deterministic fields (100% AI-off, ADR-0050 compliant).
 */
export function buildRenewalObligationTaskInput(
  entry: SignObligationRenewalListItem,
  options: { slug: string; timeZone: string; locale: SignObligationTaskLocale },
): SignObligationTaskInput {
  const { slug, timeZone, locale } = options;
  const contractTitle = entry.envelope.title.trim() || entry.obligation.counterpartyName?.trim() || entry.envelope.id;
  const titlePrefix = locale === 'en' ? '[Contract] Track obligations: ' : '[Hợp đồng] Theo dõi nghĩa vụ: ';
  const title = truncateText(`${titlePrefix}${contractTitle}`, TASK_TITLE_MAX);

  const dueDay = pickEarliestActionableDay(entry);
  const due = dueDay ? taskDueFromDay(dueDay, timeZone) : null;

  const lines: string[] = [];
  if (entry.obligation.counterpartyName) {
    lines.push(
      locale === 'en'
        ? `Counterparty: ${entry.obligation.counterpartyName}`
        : `Đối tác: ${entry.obligation.counterpartyName}`,
    );
  }
  if (entry.renewalNoticeDate) {
    lines.push(
      locale === 'en'
        ? `Renewal notice deadline: ${entry.renewalNoticeDate}`
        : `Hạn báo trước gia hạn: ${entry.renewalNoticeDate}`,
    );
  }
  if (entry.obligation.expiryDate) {
    lines.push(
      locale === 'en'
        ? `Contract expiry date: ${entry.obligation.expiryDate}`
        : `Ngày hết hạn hợp đồng: ${entry.obligation.expiryDate}`,
    );
  }
  if (entry.pendingObligationCount > 0 || entry.overdueObligationCount > 0) {
    lines.push(
      locale === 'en'
        ? `Obligations: ${entry.pendingObligationCount} pending, ${entry.overdueObligationCount} overdue`
        : `Nghĩa vụ: ${entry.pendingObligationCount} chờ thực hiện, ${entry.overdueObligationCount} quá hạn`,
    );
  }
  const link = envelopePath(slug, entry.envelope.id);
  lines.push(locale === 'en' ? `Envelope link: ${link}` : `Hồ sơ hợp đồng: ${link}`);

  const pendingMilestones = entry.obligation.obligations.filter((item) => item.status === 'pending');
  const checklist: TaskChecklistStep[] = pendingMilestones.slice(0, TASK_CHECKLIST_STEPS_MAX).map((item) => {
    const label = item.dueDate ? `${item.title.trim()} (${item.dueDate})` : item.title.trim();
    return {
      text: truncateText(label, TASK_CHECKLIST_STEP_MAX),
      done: false,
    };
  });

  const idempotencySeed = [
    'renewal',
    entry.envelope.id,
    dueDay ?? 'none',
    pendingMilestones.map((item) => item.id).join(','),
  ].join('|');

  return {
    title,
    description: truncateText(lines.join('\n'), TASK_DESCRIPTION_MAX),
    assigneePositionId: null,
    ...(due ? { due } : {}),
    ...(checklist.length > 0 ? { checklist } : {}),
    idempotencyKey: deterministicUuid(idempotencySeed),
  };
}

/**
 * Build a focused core kernel task creation payload for a single contract obligation milestone.
 */
export function buildSingleMilestoneTaskInput(params: BuildSingleMilestoneTaskParams): SignObligationTaskInput {
  const { envelopeId, envelopeTitle, counterpartyName, milestone, slug, timeZone, locale } = params;
  const milestoneTitle = milestone.title.trim();
  const contextLabel = envelopeTitle.trim() || counterpartyName?.trim() || '';
  const prefix = locale === 'en' ? '[Contract] ' : '[Hợp đồng] ';
  const rawTitle = contextLabel ? `${prefix}${milestoneTitle} (${contextLabel})` : `${prefix}${milestoneTitle}`;
  const title = truncateText(rawTitle, TASK_TITLE_MAX);

  const due = milestone.dueDate ? taskDueFromDay(milestone.dueDate, timeZone) : null;

  const lines: string[] = [];
  if (envelopeTitle.trim()) {
    lines.push(locale === 'en' ? `Contract: ${envelopeTitle.trim()}` : `Hợp đồng: ${envelopeTitle.trim()}`);
  }
  if (counterpartyName?.trim()) {
    lines.push(locale === 'en' ? `Counterparty: ${counterpartyName.trim()}` : `Đối tác: ${counterpartyName.trim()}`);
  }
  if (milestone.dueDate) {
    lines.push(locale === 'en' ? `Due date: ${milestone.dueDate}` : `Hạn hoàn thành: ${milestone.dueDate}`);
  }
  if (milestone.pageNumber !== null) {
    lines.push(locale === 'en' ? `Source page: ${milestone.pageNumber}` : `Trang trích dẫn: ${milestone.pageNumber}`);
  }
  if (milestone.quoteExcerpt?.trim()) {
    lines.push(
      locale === 'en'
        ? `Excerpt: "${milestone.quoteExcerpt.trim()}"`
        : `Trích dẫn: "${milestone.quoteExcerpt.trim()}"`,
    );
  }
  const link = envelopePath(slug, envelopeId);
  lines.push(locale === 'en' ? `Envelope link: ${link}` : `Hồ sơ hợp đồng: ${link}`);

  const idempotencySeed = ['milestone', envelopeId, milestone.id, milestone.dueDate ?? 'none'].join('|');

  return {
    title,
    description: truncateText(lines.join('\n'), TASK_DESCRIPTION_MAX),
    assigneePositionId: null,
    ...(due ? { due } : {}),
    idempotencyKey: deterministicUuid(idempotencySeed),
  };
}

/**
 * Deterministically select renewal radar entries that are overdue or due within `withinDays` (default 30),
 * skipping superseded contracts.
 */
export function selectUpcomingRenewalEntries(
  items: readonly SignObligationRenewalListItem[],
  options?: { withinDays?: number; todayIso?: string },
): SignObligationRenewalListItem[] {
  const withinDays = options?.withinDays ?? 30;
  const todayIso = options?.todayIso ?? new Date().toISOString().slice(0, 10);

  return items.filter((entry) => {
    if (entry.obligation.supersededAt || entry.obligation.supersededByEnvelopeId) {
      return false;
    }
    if (entry.overdueObligationCount > 0) return true;
    if (entry.daysUntilNotice !== null && entry.daysUntilNotice <= withinDays) return true;
    if (entry.daysUntilExpiry !== null && entry.daysUntilExpiry <= withinDays) return true;

    if (entry.nextObligationDueDate) {
      const diff = calendarDayDiff(entry.nextObligationDueDate, todayIso);
      if (diff !== null && diff <= withinDays) return true;
    }

    return entry.obligation.obligations.some((item) => {
      if (item.status !== 'pending' || !item.dueDate) return false;
      const diff = calendarDayDiff(item.dueDate, todayIso);
      return diff !== null && diff <= withinDays;
    });
  });
}

/**
 * Check whether an open task with the same normalized title already exists,
 * preventing duplicate tasks on repeat clicks or batch runs.
 */
export function isDuplicateOpenObligationTask(
  existingTasks: ReadonlyArray<{ title: string; status?: string }>,
  candidateTitle: string,
): boolean {
  const normalizedCandidate = normalizeTaskTitle(candidateTitle);
  if (!normalizedCandidate) return false;
  return existingTasks.some((task) => {
    if (task.status && CLOSED_TASK_STATUSES.has(task.status)) return false;
    return normalizeTaskTitle(task.title) === normalizedCandidate;
  });
}
