// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Dy's booking deposit reminder draft (#12388, Wave F2):
// Reads minimal zero-PII deposit facts via crm.booking.deposit_reminder_source under RLS (which checks
// global 'ai' kill switch, org/module kill switch, and conversation_setting.auto_draft), then asks
// InboxReader.bookingDepositReminderWords outside any DB transaction through the AI budget meter.
// The model receives zero booking titles, amounts, transfer codes, expiry times, links, or names; code
// validates its words and composes exact facts around them, with 100% deterministic AI-off fallback.
import {
  AiBudgetExhaustedError,
  buildFallbackBookingDepositReminder,
  composeBookingDepositReminder,
  type BookingDepositReminderFacts,
  type BookingDepositReminderLocale,
  type InboxReader,
} from '@ludy/agent';
import type {
  BookingDepositReminderAiState,
  BookingDepositReminderDraft,
  BookingDepositReminderDraftInput,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { BookingDepositReminderSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface BookingDepositAi {
  reader: Partial<Pick<InboxReader, 'bookingDepositReminderWords'>> | null;
  budget: DraftBudget;
}

export function bookingDepositAi(reader: BookingDepositAi['reader'], budget: DraftBudget): BookingDepositAi {
  return { reader, budget };
}

function formatExpiryLabel(isoAt: string, timeZone: string, locale: BookingDepositReminderLocale): string {
  let zone = timeZone;
  try {
    new Intl.DateTimeFormat('vi-VN', { timeZone: zone });
  } catch {
    zone = 'Asia/Ho_Chi_Minh';
  }
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(isoAt))
      .map((p) => [p.type, p.value]),
  ) as Record<string, string>;
  const time = `${parts.hour ?? '00'}:${parts.minute ?? '00'}`;
  const date = locale === 'en' ? `${parts.year}-${parts.month}-${parts.day}` : `${parts.day}/${parts.month}/${parts.year}`;
  return `${time} ${date} (${zone})`;
}

export async function draftBookingDepositReminderForBooking(
  runtime: Runtime,
  ai: BookingDepositAi,
  orgId: string,
  actor: UserActor,
  input: BookingDepositReminderDraftInput,
): Promise<BookingDepositReminderDraft> {
  const source = await runtime.query<BookingDepositReminderSource>(
    'crm.booking.deposit_reminder_source',
    { bookingId: input.bookingId },
    { actor, orgId },
  );
  const locale: BookingDepositReminderLocale = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const facts: BookingDepositReminderFacts = {
    locale,
    bookingTitle: source.bookingTitle,
    depositAmount: source.depositAmount,
    depositCurrency: source.depositCurrency,
    paymentCode: source.paymentCode,
    expiresAtLabel: formatExpiryLabel(source.expiresAt, source.timeZone, locale),
    hasVietQr: source.hasVietQr,
    orgName: source.orgName,
  };
  const fallback = (state: BookingDepositReminderAiState): BookingDepositReminderDraft => ({
    ai: state,
    tainted: false,
    message: buildFallbackBookingDepositReminder(facts),
    bookingTitle: source.bookingTitle,
    depositAmount: source.depositAmount,
    depositCurrency: source.depositCurrency,
    paymentCode: source.paymentCode,
    expiresAt: source.expiresAt,
  });

  const ask = ai.reader?.bookingDepositReminderWords;
  if (source.aiBlocked || !ask) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ask(
      {
        locale,
        hasVietQr: source.hasVietQr,
      },
      [source.orgName, source.bookingTitle],
    );
    if (result.kind === 'none') {
      console.error(`[booking-deposit-ai] wording refused: ${result.code}`);
      return fallback('refused');
    }
    return {
      ai: 'used',
      tainted: true,
      message: composeBookingDepositReminder(facts, result.words),
      bookingTitle: source.bookingTitle,
      depositAmount: source.depositAmount,
      depositCurrency: source.depositCurrency,
      paymentCode: source.paymentCode,
      expiresAt: source.expiresAt,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[booking-deposit-ai] wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
