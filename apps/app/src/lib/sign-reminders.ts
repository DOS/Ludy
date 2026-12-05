// SPDX-License-Identifier: AGPL-3.0-only
// Shared validation, RBAC, and stalled-progress helpers for eSign Slice 11b (#6520).
import {
  SIGN_REMINDER_FIRST_DAYS_MAX,
  SIGN_REMINDER_FIRST_DAYS_MIN,
  SIGN_REMINDER_MAX_COUNT_MAX,
  SIGN_REMINDER_MAX_COUNT_MIN,
  SIGN_REMINDER_NOTE_MAX,
  SIGN_REMINDER_REPEAT_DAYS_MAX,
  SIGN_REMINDER_REPEAT_DAYS_MIN,
  type SignReminderSettings,
} from '@ludy/kernel-contract';
import type { SignSignerRecord } from './sign-api.ts';
import type { SignEnvelopeStatus } from './sign-fields.ts';

export const DEFAULT_REMINDER_CADENCE_VALUES: Pick<
  SignReminderSettings,
  'autoRemindEnabled' | 'firstReminderDays' | 'repeatEveryDays' | 'maxReminders' | 'defaultReminderNote'
> = {
  autoRemindEnabled: false,
  firstReminderDays: 3,
  repeatEveryDays: 3,
  maxReminders: 3,
  defaultReminderNote: null,
};

export interface ReminderCadenceDraftInput {
  firstDaysRaw: string;
  repeatDaysRaw: string;
  maxCountRaw: string;
  noteRaw: string;
}

export type ReminderCadenceValidationError =
  | 'firstDaysRange'
  | 'repeatDaysRange'
  | 'maxCountRange'
  | 'noteTooLong';

export interface ValidatedReminderCadence {
  firstDays: number;
  repeatDays: number;
  maxCount: number;
  note: string | null;
}

function parseStrictIntInRange(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

/** Validates reminder cadence numeric bounds (1..30, 1..30, 1..10) and note length (<= 1000). */
export function validateReminderCadenceInput(
  input: ReminderCadenceDraftInput,
): { ok: true; value: ValidatedReminderCadence } | { ok: false; error: ReminderCadenceValidationError } {
  const firstDays = parseStrictIntInRange(
    input.firstDaysRaw,
    SIGN_REMINDER_FIRST_DAYS_MIN,
    SIGN_REMINDER_FIRST_DAYS_MAX,
  );
  if (firstDays === null) {
    return { ok: false, error: 'firstDaysRange' };
  }
  const repeatDays = parseStrictIntInRange(
    input.repeatDaysRaw,
    SIGN_REMINDER_REPEAT_DAYS_MIN,
    SIGN_REMINDER_REPEAT_DAYS_MAX,
  );
  if (repeatDays === null) {
    return { ok: false, error: 'repeatDaysRange' };
  }
  const maxCount = parseStrictIntInRange(
    input.maxCountRaw,
    SIGN_REMINDER_MAX_COUNT_MIN,
    SIGN_REMINDER_MAX_COUNT_MAX,
  );
  if (maxCount === null) {
    return { ok: false, error: 'maxCountRange' };
  }
  const cleanedNote = input.noteRaw.trim();
  if (cleanedNote.length > SIGN_REMINDER_NOTE_MAX) {
    return { ok: false, error: 'noteTooLong' };
  }
  return {
    ok: true,
    value: {
      firstDays,
      repeatDays,
      maxCount,
      note: cleanedNote.length > 0 ? cleanedNote : null,
    },
  };
}

export function canManageOrgReminders(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function canEditEnvelopeCadence(input: {
  role: string | null | undefined;
  currentUserId: string | null | undefined;
  createdBy: string | null | undefined;
  status: SignEnvelopeStatus;
  sourceKind?: string | null | undefined;
}): boolean {
  if (input.status !== 'draft' && input.status !== 'sent' && input.status !== 'in_progress') {
    return false;
  }
  if (input.role === 'owner' || input.role === 'admin') {
    return true;
  }
  if (input.role === 'member' && Boolean(input.currentUserId) && input.createdBy === input.currentUserId) {
    return true;
  }
  return false;
}

export function getEligibleEmailRemindSigners(
  signers: readonly SignSignerRecord[],
): readonly SignSignerRecord[] {
  return signers.filter(
    (signer) =>
      signer.signerRole !== 'cc' &&
      (signer.status === 'pending' || signer.status === 'viewed') &&
      signer.deliveryMode === 'email' &&
      Boolean(signer.email),
  );
}

export function isSignerStalledAfterReminders(
  signer: Pick<SignSignerRecord, 'signerRole' | 'status' | 'autoReminderCount'>,
  envelope: {
    status: SignEnvelopeStatus;
    autoRemindCadenceEnabled?: boolean | undefined;
    reminderMaxCount?: number | undefined;
  },
): boolean {
  if (envelope.status !== 'sent' && envelope.status !== 'in_progress') return false;
  if (!envelope.autoRemindCadenceEnabled) return false;
  if (signer.signerRole === 'cc') return false;
  if (signer.status !== 'pending' && signer.status !== 'viewed') return false;
  const maxCount = envelope.reminderMaxCount ?? DEFAULT_REMINDER_CADENCE_VALUES.maxReminders;
  return (signer.autoReminderCount ?? 0) >= maxCount;
}
