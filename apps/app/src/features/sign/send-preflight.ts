// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic Pre-Send Preflight Checklist helper for the eSign Send Confirmation modal (#12290).
// Evaluates recipients, assigned fields, delivery contacts, expiry, deposit, and reminder settings with
// zero LLM calls (100% AI-off parity).
import type { SignDeliveryMode, SignSignerRole } from '../../lib/sign-fields.ts';

export type SendPreflightSeverity = 'blocker' | 'warning' | 'pass';

export type SendPreflightCategory =
  | 'recipients'
  | 'fields'
  | 'delivery'
  | 'expiry'
  | 'deposit'
  | 'reminder';

export type SendPreflightCheckCode =
  | 'NO_RECIPIENTS'
  | 'SIGNER_MISSING_FIELD'
  | 'EMAIL_MODE_MISSING_EMAIL'
  | 'EMAIL_OTP_MISSING_EMAIL'
  | 'EXPIRY_IN_PAST'
  | 'NO_EXPIRY_SET'
  | 'LINK_MODE_PRIVATE_SHARE'
  | 'FIELDS_ASSIGNED'
  | 'DELIVERY_EMAIL_READY'
  | 'EXPIRY_SET'
  | 'DEPOSIT_CONFIGURED'
  | 'REMINDER_CONFIGURED';

export type SendPreflightFocusSection = 'signers' | 'fields' | 'meta';

export interface SendPreflightJumpTarget {
  readonly focusSection: SendPreflightFocusSection;
  readonly signerId?: string | undefined;
}

export interface SendPreflightCheck {
  readonly id: string;
  readonly severity: SendPreflightSeverity;
  readonly category: SendPreflightCategory;
  readonly code: SendPreflightCheckCode;
  readonly params?: Readonly<Record<string, string>> | undefined;
  readonly jumpTarget?: SendPreflightJumpTarget | undefined;
}

export interface SendPreflightSignerInput {
  readonly id: string;
  readonly name: string;
  readonly email?: string | null | undefined;
  readonly phone?: string | null | undefined;
  readonly signerRole: SignSignerRole | string;
  readonly deliveryMode: SignDeliveryMode | string;
  readonly requireEmailOtp?: boolean | undefined;
}

export interface SendPreflightFieldInput {
  readonly signerId: string;
  readonly fieldType?: string | undefined;
}

export interface SendPreflightDepositInput {
  readonly amountMode: 'fixed' | 'formula' | string;
  readonly amount?: string | null | undefined;
  readonly formulaFieldKey?: string | null | undefined;
  readonly depositPercent?: number | null | undefined;
  readonly dueDays?: number | null | undefined;
}

export interface SendPreflightReminderInput {
  readonly autoRemindBeforeExpiry?: boolean | undefined;
  readonly autoRemindCadenceEnabled?: boolean | undefined;
  readonly reminderFirstDays?: number | null | undefined;
  readonly reminderRepeatDays?: number | null | undefined;
  readonly reminderMaxCount?: number | null | undefined;
}

export interface SendPreflightInput {
  readonly signers: readonly SendPreflightSignerInput[];
  readonly fields: readonly SendPreflightFieldInput[];
  readonly expiresAt?: string | null | undefined;
  readonly deposit?: SendPreflightDepositInput | null | undefined;
  readonly reminder?: SendPreflightReminderInput | null | undefined;
  readonly nowMs?: number | undefined;
}

export interface SendPreflightSummary {
  readonly totalRecipients: number;
  readonly signerCount: number;
  readonly approverCount: number;
  readonly ccCount: number;
  readonly emailDeliveryCount: number;
  readonly linkDeliveryCount: number;
  readonly totalFields: number;
  readonly hasExpiry: boolean;
  readonly hasDeposit: boolean;
  readonly hasAutoReminder: boolean;
}

export interface SendPreflightReport {
  readonly checks: readonly SendPreflightCheck[];
  readonly blockers: readonly SendPreflightCheck[];
  readonly warnings: readonly SendPreflightCheck[];
  readonly passed: readonly SendPreflightCheck[];
  readonly blockerCount: number;
  readonly warningCount: number;
  readonly passCount: number;
  readonly hasBlockers: boolean;
  readonly canSend: boolean;
  readonly summary: SendPreflightSummary;
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmailAddress(raw: string | null | undefined): boolean {
  const trimmed = (raw ?? '').trim();
  return trimmed.length > 0 && SIMPLE_EMAIL_RE.test(trimmed);
}

function normalizeDisplayName(raw: string | null | undefined, index: number): string {
  const trimmed = (raw ?? '').trim();
  return trimmed.length > 0 ? trimmed : `#${index + 1}`;
}

/**
 * Formats a decimal string representing whole VND into a dot-grouped string
 * without converting through JS Number (preserving exact decimal-string money rules).
 */
export function formatPreflightVndAmount(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  const match = /^([0-9]+)(?:\.([0-9]+))?$/.exec(trimmed);
  if (!match) return trimmed;
  const rawInt = (match[1] ?? '0').replace(/^0+(?=\d)/, '');
  const grouped = rawInt.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const frac = (match[2] ?? '').replace(/0+$/, '');
  return frac.length > 0 ? `${grouped},${frac}` : grouped;
}

/**
 * Formats an ISO timestamp in ICT (Asia/Ho_Chi_Minh, GMT+7) for display in the preflight checklist.
 */
export function formatPreflightExpiry(iso: string | null | undefined, locale: 'vi' | 'en'): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const formatter = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return formatter.format(new Date(ms));
}

export function buildSendPreflightChecks(input: SendPreflightInput): SendPreflightReport {
  const nowMs = input.nowMs ?? Date.now();
  const blockers: SendPreflightCheck[] = [];
  const warnings: SendPreflightCheck[] = [];
  const passed: SendPreflightCheck[] = [];

  const fieldCountBySigner = new Map<string, number>();
  for (const field of input.fields) {
    fieldCountBySigner.set(field.signerId, (fieldCountBySigner.get(field.signerId) ?? 0) + 1);
  }

  let signerCount = 0;
  let approverCount = 0;
  let ccCount = 0;
  let emailDeliveryCount = 0;
  let linkDeliveryCount = 0;
  const linkRecipientNames: string[] = [];
  let firstLinkSignerId: string | undefined;

  for (let i = 0; i < input.signers.length; i += 1) {
    const recipient = input.signers[i];
    if (!recipient) continue;
    const role = recipient.signerRole;
    if (role === 'approver') {
      approverCount += 1;
    } else if (role === 'cc') {
      ccCount += 1;
    } else {
      signerCount += 1;
    }

    const displayName = normalizeDisplayName(recipient.name, i);

    // Hard blocker: signer-role recipient with 0 assigned fields (approver/cc roles do not require fields).
    if (role === 'signer') {
      const assignedFields = fieldCountBySigner.get(recipient.id) ?? 0;
      if (assignedFields === 0) {
        blockers.push({
          id: `signer-missing-field-${recipient.id}`,
          severity: 'blocker',
          category: 'fields',
          code: 'SIGNER_MISSING_FIELD',
          params: { name: displayName },
          jumpTarget: { focusSection: 'fields', signerId: recipient.id },
        });
      }
    }

    // Delivery contact check: email mode or requireEmailOtp needs a valid email.
    if (recipient.deliveryMode === 'email') {
      emailDeliveryCount += 1;
    } else if (recipient.deliveryMode === 'link' && role !== 'cc') {
      linkDeliveryCount += 1;
      linkRecipientNames.push(displayName);
      if (firstLinkSignerId === undefined) {
        firstLinkSignerId = recipient.id;
      }
    }

    if (recipient.deliveryMode === 'email' && !isValidEmailAddress(recipient.email)) {
      blockers.push({
        id: `email-missing-${recipient.id}`,
        severity: 'blocker',
        category: 'delivery',
        code: 'EMAIL_MODE_MISSING_EMAIL',
        params: { name: displayName },
        jumpTarget: { focusSection: 'signers', signerId: recipient.id },
      });
    } else if (recipient.requireEmailOtp === true && !isValidEmailAddress(recipient.email)) {
      blockers.push({
        id: `email-otp-missing-${recipient.id}`,
        severity: 'blocker',
        category: 'delivery',
        code: 'EMAIL_OTP_MISSING_EMAIL',
        params: { name: displayName },
        jumpTarget: { focusSection: 'signers', signerId: recipient.id },
      });
    }
  }

  const activeRecipientCount = signerCount + approverCount;
  if (input.signers.length === 0 || activeRecipientCount === 0) {
    blockers.unshift({
      id: 'no-recipients',
      severity: 'blocker',
      category: 'recipients',
      code: 'NO_RECIPIENTS',
      jumpTarget: { focusSection: 'signers' },
    });
  } else {
    const hasFieldBlocker = blockers.some((c) => c.code === 'SIGNER_MISSING_FIELD');
    if (!hasFieldBlocker) {
      passed.push({
        id: 'fields-assigned',
        severity: 'pass',
        category: 'fields',
        code: 'FIELDS_ASSIGNED',
        params: {
          signers: String(signerCount),
          approvers: String(approverCount),
          cc: String(ccCount),
          fields: String(input.fields.length),
        },
      });
    }
  }

  const hasEmailBlocker = blockers.some((c) => c.code === 'EMAIL_MODE_MISSING_EMAIL');
  if (emailDeliveryCount > 0 && !hasEmailBlocker) {
    passed.push({
      id: 'delivery-email-ready',
      severity: 'pass',
      category: 'delivery',
      code: 'DELIVERY_EMAIL_READY',
      params: { count: String(emailDeliveryCount) },
    });
  }

  if (linkDeliveryCount > 0) {
    const displayedNames =
      linkRecipientNames.length > 3
        ? `${linkRecipientNames.slice(0, 3).join(', ')} +${linkRecipientNames.length - 3}`
        : linkRecipientNames.join(', ');
    warnings.push({
      id: 'link-mode-private-share',
      severity: 'warning',
      category: 'delivery',
      code: 'LINK_MODE_PRIVATE_SHARE',
      params: {
        count: String(linkDeliveryCount),
        names: displayedNames,
      },
      jumpTarget: {
        focusSection: 'signers',
        ...(firstLinkSignerId ? { signerId: firstLinkSignerId } : {}),
      },
    });
  }

  // Expiry check.
  const trimmedExpiry = (input.expiresAt ?? '').trim();
  const expiryMs = trimmedExpiry.length > 0 ? Date.parse(trimmedExpiry) : Number.NaN;
  const hasValidExpiry = trimmedExpiry.length > 0 && Number.isFinite(expiryMs);
  if (!hasValidExpiry) {
    warnings.push({
      id: 'no-expiry-set',
      severity: 'warning',
      category: 'expiry',
      code: 'NO_EXPIRY_SET',
      jumpTarget: { focusSection: 'meta' },
    });
  } else if (expiryMs <= nowMs) {
    blockers.push({
      id: 'expiry-in-past',
      severity: 'blocker',
      category: 'expiry',
      code: 'EXPIRY_IN_PAST',
      params: { expiresAt: trimmedExpiry },
      jumpTarget: { focusSection: 'meta' },
    });
  } else {
    passed.push({
      id: 'expiry-set',
      severity: 'pass',
      category: 'expiry',
      code: 'EXPIRY_SET',
      params: { expiresAt: trimmedExpiry },
    });
  }

  // Optional deposit summary.
  const deposit = input.deposit ?? null;
  const hasDeposit = Boolean(deposit);
  if (deposit) {
    const formattedAmount = formatPreflightVndAmount(deposit.amount);
    const params: Record<string, string> = {
      mode: deposit.amountMode === 'formula' ? 'formula' : 'fixed',
    };
    if (formattedAmount) params.amount = formattedAmount;
    if (deposit.depositPercent !== null && deposit.depositPercent !== undefined) {
      params.percent = String(deposit.depositPercent);
    }
    if (deposit.formulaFieldKey) params.fieldKey = deposit.formulaFieldKey;
    if (deposit.dueDays !== null && deposit.dueDays !== undefined && deposit.dueDays > 0) {
      params.dueDays = String(deposit.dueDays);
    }
    passed.push({
      id: 'deposit-configured',
      severity: 'pass',
      category: 'deposit',
      code: 'DEPOSIT_CONFIGURED',
      params,
    });
  }

  // Optional reminder summary.
  const reminder = input.reminder ?? null;
  const hasCadence = Boolean(reminder?.autoRemindCadenceEnabled);
  const hasExpiryReminder = Boolean(reminder?.autoRemindBeforeExpiry && hasValidExpiry && expiryMs > nowMs);
  const hasAutoReminder = hasCadence || hasExpiryReminder;
  if (hasAutoReminder) {
    const params: Record<string, string> = {
      mode: hasCadence && hasExpiryReminder ? 'both' : hasCadence ? 'cadence' : 'before_expiry',
    };
    if (hasCadence) {
      if (reminder?.reminderFirstDays) params.firstDays = String(reminder.reminderFirstDays);
      if (reminder?.reminderRepeatDays) params.repeatDays = String(reminder.reminderRepeatDays);
      if (reminder?.reminderMaxCount) params.maxCount = String(reminder.reminderMaxCount);
    }
    passed.push({
      id: 'reminder-configured',
      severity: 'pass',
      category: 'reminder',
      code: 'REMINDER_CONFIGURED',
      params,
    });
  }

  const checks: SendPreflightCheck[] = [...blockers, ...warnings, ...passed];

  return {
    checks,
    blockers,
    warnings,
    passed,
    blockerCount: blockers.length,
    warningCount: warnings.length,
    passCount: passed.length,
    hasBlockers: blockers.length > 0,
    canSend: blockers.length === 0,
    summary: {
      totalRecipients: input.signers.length,
      signerCount,
      approverCount,
      ccCount,
      emailDeliveryCount,
      linkDeliveryCount,
      totalFields: input.fields.length,
      hasExpiry: hasValidExpiry && expiryMs > nowMs,
      hasDeposit,
      hasAutoReminder,
    },
  };
}

export interface SendPreflightJumpPlan {
  readonly shouldCloseStudio: boolean;
  readonly shouldFocusMainPage: boolean;
}

/**
 * Decides how to transition out of the Send Confirmation modal when jumping to fix a preflight item.
 * When opened from Prepare Studio, `meta` and `signers` fixes live behind the Studio overlay, so
 * Studio must close before focusing them; `fields` fixes stay inside Studio when already open.
 */
export function planSendPreflightJump(
  target: SendPreflightJumpTarget,
  studioOpen: boolean,
): SendPreflightJumpPlan {
  if (studioOpen && target.focusSection === 'fields') {
    return { shouldCloseStudio: false, shouldFocusMainPage: false };
  }
  return {
    shouldCloseStudio: studioOpen && target.focusSection !== 'fields',
    shouldFocusMainPage: true,
  };
}
