// SPDX-License-Identifier: AGPL-3.0-only
// Display normalization and pure workbench helpers for payment reminders UI (#7014, #7890 Wave 63c):
// matches the oneLine sanitizer used by modules/finance/src/payment-reminder-mail.ts and keeps stage,
// channel, repeat-guard, transfer-tag, and decimal total logic deterministic and unit-testable.
import { Decimal } from '@ludy/l10n-vn';
import type { PaymentReminderCustomer, PaymentReminderDraft, ReminderChannel, ReminderStage } from '@ludy/kernel-contract';

export type ReminderStageFilter = 'all' | ReminderStage;
export type ReminderChannelFilter = 'all' | ReminderChannel;

export const REMINDER_REPEAT_GUARD_DAYS = 3;
export const REMINDER_WEEK_DAYS = 7;

export function oneLine(value: string, max = 200): string {
  const flat = value
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function resolveCustomerStage(customer: Pick<PaymentReminderCustomer, 'stage' | 'daysOverdue'>): ReminderStage {
  if (customer.stage) return customer.stage;
  if (customer.daysOverdue < 0) return 'pre_due_3d';
  if (customer.daysOverdue === 0) return 'due';
  return 'overdue';
}

export function resolveDraftStage(draft: Pick<PaymentReminderDraft, 'stage' | 'invoices'>): ReminderStage {
  if (draft.stage) return draft.stage;
  if (draft.invoices.some((inv) => inv.daysOverdue >= 1)) return 'overdue';
  if (draft.invoices.some((inv) => inv.daysOverdue === 0)) return 'due';
  if (draft.invoices.some((inv) => inv.daysOverdue < 0)) return 'pre_due_3d';
  return 'overdue';
}

export function resolveEffectiveChannel(
  draft: Pick<PaymentReminderDraft, 'defaultChannel' | 'zaloAvailable'>,
  chosen: ReminderChannel | undefined,
): ReminderChannel {
  const candidate = chosen ?? draft.defaultChannel ?? 'email';
  if (candidate === 'zalo_oa' && draft.zaloAvailable !== true) return 'email';
  return candidate;
}

function parseIsoDayUtc(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  return Date.UTC(year, month - 1, day);
}

export function isRemindedWithinDays(lastReminderAt: string | null | undefined, today: string, windowDays: number): boolean {
  if (!lastReminderAt) return false;
  const sentMs = parseIsoDayUtc(lastReminderAt);
  const todayMs = parseIsoDayUtc(today);
  if (sentMs === null || todayMs === null) return false;
  const diffDays = Math.floor((todayMs - sentMs) / 86_400_000);
  return diffDays >= 0 && diffDays <= windowDays;
}

export function isWithinRepeatGuard(
  lastReminderAt: string | null | undefined,
  today: string,
  guardDays = REMINDER_REPEAT_GUARD_DAYS,
): boolean {
  return isRemindedWithinDays(lastReminderAt, today, guardDays);
}

// Single-invoice drafts with a Wave 63a deterministic `LDY <series>-<number>` transfer tag surface that tag;
// multi-invoice aggregate reminders or drafts without `transferTag` keep the customer-level `LN...` memo.
export function resolveDisplayTransferTag(draft: Pick<PaymentReminderDraft, 'memo' | 'invoices'>): string {
  if (draft.invoices.length === 1) {
    const tag = draft.invoices[0]?.transferTag?.trim();
    if (tag) return tag;
  }
  return draft.memo;
}

export function filterReminderCustomers(
  customers: readonly PaymentReminderCustomer[],
  filters: {
    stage: ReminderStageFilter;
    channel: ReminderChannelFilter;
    search: string;
  },
): PaymentReminderCustomer[] {
  const needle = filters.search.trim().toLocaleLowerCase('vi');
  return customers.filter((customer) => {
    if (filters.stage !== 'all' && resolveCustomerStage(customer) !== filters.stage) return false;
    if (filters.channel === 'email' && customer.email === null) return false;
    if (filters.channel === 'zalo_oa' && customer.zaloAvailable !== true) return false;
    if (needle && !customer.name.toLocaleLowerCase('vi').includes(needle) && !(customer.email ?? '').toLocaleLowerCase('vi').includes(needle)) {
      return false;
    }
    return true;
  });
}

export function sumMoneyStrings(values: readonly string[]): string {
  let total = new Decimal(0);
  for (const value of values) {
    if (!value) continue;
    try {
      total = total.plus(new Decimal(value));
    } catch {
      // Ignore malformed decimal strings defensively.
    }
  }
  return total.toFixed();
}

export function mapSendStatusToOutcomeState(status: 'queued' | 'sent' | 'suppressed' | 'failed'): 'sent' | 'suppressed' | 'failed' {
  if (status === 'suppressed') return 'suppressed';
  if (status === 'failed') return 'failed';
  return 'sent';
}

export function resolveSendSubject(editedSubject: string, fallbackSubject: string, channel: ReminderChannel): string {
  if (channel === 'zalo_oa') return editedSubject.trim() || fallbackSubject;
  return editedSubject;
}

export type ReminderTextField = 'subject' | 'greeting' | 'lead' | 'closing';

const REMINDER_TEXT_FIELDS: ReadonlySet<string> = new Set<ReminderTextField>(['subject', 'greeting', 'lead', 'closing']);

// Reads the exact invalid field names from a REMINDER_AI_TEXT_INVALID refusal (`data.fields` on oRPC, `details.fields` on DomainError),
// or returns null when the error carries no explicit field list so callers can fall back gracefully (#8256).
export function reminderInvalidFields(error: unknown): ReadonlySet<ReminderTextField> | null {
  const carrier = error as { data?: { fields?: unknown }; details?: { fields?: unknown } } | null | undefined;
  const raw = carrier?.data?.fields ?? carrier?.details?.fields;
  if (!Array.isArray(raw)) return null;
  const fields = new Set<ReminderTextField>();
  for (const item of raw) {
    if (typeof item === 'string' && REMINDER_TEXT_FIELDS.has(item)) fields.add(item as ReminderTextField);
  }
  return fields.size > 0 ? fields : null;
}

// Cap concurrent payment_reminder.draft RPC fetches in the Batch Review sheet so selecting many customers
// does not fan out N simultaneous requests against the backend.
export const PAYMENT_REMINDER_DRAFT_CONCURRENCY = 4;

export function createConcurrencyLimiter(maxConcurrent: number): <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T> {
  const limit = Math.max(1, Math.floor(maxConcurrent));
  let active = 0;
  const queue: Array<() => void> = [];

  const wakeNext = () => {
    if (active < limit) {
      const next = queue.shift();
      if (next) next();
    }
  };

  return async function run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    while (active >= limit) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = queue.indexOf(wake);
          if (idx !== -1) queue.splice(idx, 1);
          wakeNext();
          reject(new DOMException('Aborted', 'AbortError'));
        };
        const wake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        queue.push(wake);
      });
      if (signal?.aborted) {
        wakeNext();
        throw new DOMException('Aborted', 'AbortError');
      }
    }
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      wakeNext();
    }
  };
}
