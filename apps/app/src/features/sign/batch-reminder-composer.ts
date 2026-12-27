// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for Wave 48B (Slice 160, #12780): Multi-Envelope Batch Reminder Composer.
// Zero React imports, zero LLM calls, safe text neutralization, and strict #12657 org/session scope fencing.
import type { SignEnvelopeSummary } from '../../lib/sign-api.ts';
import { isConfidentialSignSourceKind } from '../../lib/sign-zalo-handoff.ts';

export type BatchReminderTone = 'polite' | 'urgent';
export type BatchReminderLocale = 'vi' | 'en';

export interface BatchReminderPendingSigner {
  readonly displayName: string;
  readonly status: 'pending' | 'viewed';
  readonly signerRole: 'signer' | 'approver';
  readonly viewedAt: string | null;
}

export interface BatchReminderItem {
  readonly envelopeId: string;
  readonly title: string;
  readonly status: 'sent' | 'in_progress';
  readonly sentAt: string | null;
  readonly expiresAt: string | null;
  readonly daysWaiting: number;
  readonly isExpiringSoon: boolean;
  readonly isExpired: boolean;
  readonly pendingSigners: readonly BatchReminderPendingSigner[];
  readonly signedCount: number;
  readonly totalSigners: number;
  readonly isConfidential: boolean;
}

export type BatchReminderDispatchStatus =
  | 'idle'
  | 'sending'
  | 'sent'
  | 'skipped_no_email'
  | 'aborted'
  | 'error';

export interface BatchReminderDispatchResult {
  readonly envelopeId: string;
  readonly status: BatchReminderDispatchStatus;
  readonly remindedSignerCount: number;
  readonly errorMessage?: string | undefined;
}

export interface BatchReminderMessageOptions {
  readonly tone: BatchReminderTone;
  readonly locale: BatchReminderLocale;
  readonly senderOrgName?: string | null | undefined;
}

export interface ScopedReminderSignerRecord {
  readonly id: string;
  readonly signerRole: string;
  readonly status: string;
  readonly deliveryMode: string;
  readonly email: string | null;
}

export interface DispatchScopedBatchEmailRemindersInput {
  readonly envelopeIds: readonly string[];
  readonly targetSlug: string | null;
  readonly expectedSessionId: string | null | undefined;
  readonly isScopeCurrent: () => boolean;
  readonly getEnvelope: (
    envelopeId: string,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{ readonly signers: readonly ScopedReminderSignerRecord[] }>;
  readonly remindEnvelope: (
    envelopeId: string,
    signerId?: string,
    options?: { subject?: string | null; message?: string | null },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<unknown>;
  readonly formatError?: ((error: unknown) => string) | undefined;
  readonly onItemUpdate?: ((result: BatchReminderDispatchResult) => void) | undefined;
}

export interface DispatchScopedBatchEmailRemindersSummary {
  readonly results: readonly BatchReminderDispatchResult[];
  readonly sentCount: number;
  readonly skippedCount: number;
  readonly errorCount: number;
  readonly abortedCount: number;
  readonly aborted: boolean;
  readonly abortedBySessionError: boolean;
}

const MS_PER_DAY = 86_400_000;
const EXPIRING_SOON_WINDOW_MS = 48 * 3_600_000;

/**
 * Strips control/invisible characters, line breaks, and curly braces so untrusted envelope titles,
 * signer names, or org names cannot inject formatting or template placeholders.
 */
export function sanitizeBatchReminderText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}{}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function isBatchRemindableEnvelope(
  envelope: Pick<SignEnvelopeSummary, 'status'>,
): envelope is Pick<SignEnvelopeSummary, 'status'> & { status: 'sent' | 'in_progress' } {
  return envelope.status === 'sent' || envelope.status === 'in_progress';
}

/**
 * Returns true only when an auth state change represents a real session loss or switch
 * relative to the currently pinned session ID. Same-session SIGNED_IN (emitted by auth-js
 * on tab visibility regain) and TOKEN_REFRESHED for the same session do NOT abort an active batch.
 */
export function shouldInvalidateBatchReminderSession(
  event: string,
  nextSessionId: string | null,
  pinnedSessionId: string | null | undefined,
): boolean {
  if (pinnedSessionId === undefined) return false;
  if (event === 'SIGNED_OUT') return true;
  if (pinnedSessionId === null) {
    return nextSessionId !== null;
  }
  if (!nextSessionId) return true;
  return nextSessionId !== pinnedSessionId;
}

/**
 * Computes whole non-negative days waiting since `sentAt` (falling back to `createdAt`).
 * Returns 0 when timestamp is missing, invalid, or in the future relative to `nowMs`.
 */
export function computeDaysWaiting(
  sentAt: string | null | undefined,
  createdAt: string | null | undefined,
  nowMs: number = Date.now(),
): number {
  const ref = sentAt ?? createdAt;
  if (!ref) return 0;
  const refMs = Date.parse(ref);
  if (!Number.isFinite(refMs) || !Number.isFinite(nowMs)) return 0;
  if (nowMs <= refMs) return 0;
  return Math.floor((nowMs - refMs) / MS_PER_DAY);
}

export function extractPendingSigners(
  envelope: Pick<SignEnvelopeSummary, 'recipients'>,
): BatchReminderPendingSigner[] {
  const recipients = envelope.recipients ?? [];
  const pending: BatchReminderPendingSigner[] = [];
  for (const recipient of recipients) {
    if (recipient.status !== 'pending' && recipient.status !== 'viewed') continue;
    pending.push({
      displayName: sanitizeBatchReminderText(recipient.displayName),
      status: recipient.status,
      signerRole: recipient.signerRole,
      viewedAt: recipient.viewedAt ?? null,
    });
  }
  return pending;
}

/**
 * Filters to pending (`sent` / `in_progress`) envelopes, computes days waiting and expiry flags,
 * and sorts longest-waiting envelopes first so owners chase the most overdue contracts first.
 */
export function buildBatchReminderItems(
  envelopes: readonly SignEnvelopeSummary[],
  nowMs: number = Date.now(),
): BatchReminderItem[] {
  const items: BatchReminderItem[] = [];
  const seen = new Set<string>();

  for (const envelope of envelopes) {
    if (!isBatchRemindableEnvelope(envelope)) continue;
    if (seen.has(envelope.id)) continue;
    seen.add(envelope.id);

    const daysWaiting = computeDaysWaiting(envelope.sentAt, envelope.createdAt, nowMs);
    const expiresMs = envelope.expiresAt ? Date.parse(envelope.expiresAt) : Number.NaN;
    const isExpired = Number.isFinite(expiresMs) && expiresMs <= nowMs;
    const isExpiringSoon =
      Number.isFinite(expiresMs) && expiresMs > nowMs && expiresMs - nowMs <= EXPIRING_SOON_WINDOW_MS;

    items.push({
      envelopeId: envelope.id,
      title: sanitizeBatchReminderText(envelope.title) || 'Document',
      status: envelope.status,
      sentAt: envelope.sentAt ?? null,
      expiresAt: envelope.expiresAt ?? null,
      daysWaiting,
      isExpiringSoon,
      isExpired,
      pendingSigners: extractPendingSigners(envelope),
      signedCount: envelope.signerSummary.signed,
      totalSigners: envelope.signerSummary.total,
      isConfidential: isConfidentialSignSourceKind(envelope.sourceKind),
    });
  }

  return items.sort((a, b) => {
    if (b.daysWaiting !== a.daysWaiting) return b.daysWaiting - a.daysWaiting;
    if (a.isExpiringSoon !== b.isExpiringSoon) return a.isExpiringSoon ? -1 : 1;
    const titleCmp = a.title.localeCompare(b.title);
    if (titleCmp !== 0) return titleCmp;
    return a.envelopeId.localeCompare(b.envelopeId);
  });
}

export function formatPendingSignersLabel(
  signers: readonly BatchReminderPendingSigner[],
  locale: BatchReminderLocale,
): string {
  const names = signers
    .map((s) => sanitizeBatchReminderText(s.displayName))
    .filter((name) => name.length > 0);
  if (names.length === 0) {
    return locale === 'en' ? 'there' : 'Anh/Chị';
  }
  return names.join(', ');
}

/**
 * Builds a deterministic, ready-to-send Zalo/SMS reminder message for one pending envelope.
 * Zero LLM calls; all dynamic fields are neutralized via `sanitizeBatchReminderText`.
 */
export function buildBatchReminderMessage(
  item: BatchReminderItem,
  options: BatchReminderMessageOptions,
): string {
  const { tone, locale } = options;
  const cleanTitle = sanitizeBatchReminderText(item.title) || (locale === 'en' ? 'Document' : 'Tài liệu ký kết');
  const cleanOrg = sanitizeBatchReminderText(options.senderOrgName);
  const signerLabel = formatPendingSignersLabel(item.pendingSigners, locale);

  if (locale === 'en') {
    const waitingClause =
      item.daysWaiting > 0
        ? ` (waiting ${item.daysWaiting} ${item.daysWaiting === 1 ? 'day' : 'days'})`
        : '';
    const orgClause = cleanOrg ? ` from ${cleanOrg}` : '';

    if (tone === 'urgent') {
      return [
        `Hello ${signerLabel},`,
        `Urgent reminder: "${cleanTitle}" is still awaiting your signature${waitingClause}${orgClause} and needs to be completed today.`,
        'Please open your email or signing link to sign as soon as possible. Thank you!',
      ].join('\n');
    }

    return [
      `Hello ${signerLabel},`,
      `A friendly reminder to review and sign "${cleanTitle}"${waitingClause}${orgClause}.`,
      'Please check your email or signing link to complete it when convenient. Thank you!',
    ].join('\n');
  }

  const waitingClause = item.daysWaiting > 0 ? ` (đã gửi ${item.daysWaiting} ngày)` : '';
  const orgClause = cleanOrg ? ` từ ${cleanOrg}` : '';

  if (tone === 'urgent') {
    return [
      `Kính gửi ${signerLabel},`,
      `Tài liệu "${cleanTitle}" đang chờ ký${waitingClause}${orgClause} và cần hoàn tất gấp để kịp tiến độ.`,
      'Anh/Chị vui lòng ưu tiên mở email hoặc liên kết ký và hoàn tất trong hôm nay giúp bên em. Xin cảm ơn!',
    ].join('\n');
  }

  return [
    `Kính gửi ${signerLabel},`,
    `Nhắc nhẹ Anh/Chị xem và ký tài liệu "${cleanTitle}"${waitingClause}${orgClause}.`,
    'Anh/Chị vui lòng kiểm tra email hoặc liên kết ký đã gửi để hoàn tất sớm giúp bên em nhé. Xin cảm ơn!',
  ].join('\n');
}

/**
 * Formats a combined Copy All checklist containing every selected pending envelope's summary
 * and ready-to-send Zalo/SMS reminder message.
 */
export function buildBatchReminderChecklist(
  items: readonly BatchReminderItem[],
  options: BatchReminderMessageOptions,
): string {
  const eligible = items.filter((item) => !item.isExpired && !item.isConfidential);
  if (eligible.length === 0) return '';
  const { locale } = options;

  const header =
    locale === 'en'
      ? `Signature reminder checklist (${eligible.length} ${eligible.length === 1 ? 'document' : 'documents'}):`
      : `Danh sách nhắc ký (${eligible.length} tài liệu):`;

  const sections = eligible.map((item, idx) => {
    const cleanTitle = sanitizeBatchReminderText(item.title) || (locale === 'en' ? 'Document' : 'Tài liệu ký kết');
    const signers = formatPendingSignersLabel(item.pendingSigners, locale);
    const waitingText =
      locale === 'en'
        ? item.daysWaiting > 0
          ? `${item.daysWaiting} ${item.daysWaiting === 1 ? 'day' : 'days'} waiting`
          : 'sent today'
        : item.daysWaiting > 0
          ? `chờ ${item.daysWaiting} ngày`
          : 'gửi hôm nay';

    const metaLine =
      locale === 'en'
        ? `${idx + 1}. "${cleanTitle}" | Pending: ${signers} | ${waitingText}`
        : `${idx + 1}. "${cleanTitle}" | Chờ ký: ${signers} | ${waitingText}`;

    const message = buildBatchReminderMessage(item, options);
    return `${metaLine}\n${message}`;
  });

  return [header, ...sections].join('\n\n');
}

function isSessionFenceError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'SignSessionMismatchError' || name === 'SignSessionUnverifiedError';
}

function isRemindRateLimitedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'SIGN_REMIND_RATE_LIMITED') return true;
  if (error instanceof Error && error.message.includes('SIGN_REMIND_RATE_LIMITED')) return true;
  return false;
}

function defaultFormatError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

/**
 * Dispatches optional API email reminders sequentially across pending envelopes with strict
 * #12657 org/session scope fencing: pins `targetSlug` and `expectedSessionId` before every call
 * and immediately aborts remaining envelopes on org/session/dialog switch or session mismatch error.
 */
export async function dispatchScopedBatchEmailReminders(
  input: DispatchScopedBatchEmailRemindersInput,
): Promise<DispatchScopedBatchEmailRemindersSummary> {
  const results: BatchReminderDispatchResult[] = [];
  const formatErr = input.formatError ?? defaultFormatError;
  let sentCount = 0;
  let skippedCount = 0;
  let errorCount = 0;
  let abortedCount = 0;
  let aborted = false;
  let abortedBySessionError = false;

  const record = (result: BatchReminderDispatchResult) => {
    results.push(result);
    if (result.status === 'sent') sentCount += 1;
    else if (result.status === 'skipped_no_email') skippedCount += 1;
    else if (result.status === 'error') errorCount += 1;
    else if (result.status === 'aborted') abortedCount += 1;
    input.onItemUpdate?.(result);
  };

  const abortRemainingFrom = (startIndex: number, reasonMessage?: string) => {
    aborted = true;
    for (let i = startIndex; i < input.envelopeIds.length; i += 1) {
      const id = input.envelopeIds[i]!;
      record({
        envelopeId: id,
        status: 'aborted',
        remindedSignerCount: 0,
        ...(reasonMessage ? { errorMessage: reasonMessage } : {}),
      });
    }
  };

  for (let i = 0; i < input.envelopeIds.length; i += 1) {
    const envelopeId = input.envelopeIds[i]!;
    if (!input.isScopeCurrent()) {
      abortRemainingFrom(i);
      break;
    }

    input.onItemUpdate?.({
      envelopeId,
      status: 'sending',
      remindedSignerCount: 0,
    });

    try {
      const detail = await input.getEnvelope(envelopeId, input.targetSlug, input.expectedSessionId);
      if (!input.isScopeCurrent()) {
        abortRemainingFrom(i);
        break;
      }

      const dueSigners = detail.signers.filter(
        (s) => s.signerRole !== 'cc' && (s.status === 'pending' || s.status === 'viewed'),
      );
      const emailDue = dueSigners.filter((s) => s.deliveryMode === 'email' && Boolean(s.email));

      if (emailDue.length === 0) {
        record({
          envelopeId,
          status: 'skipped_no_email',
          remindedSignerCount: 0,
        });
        continue;
      }

      if (emailDue.length === dueSigners.length) {
        if (!input.isScopeCurrent()) {
          abortRemainingFrom(i);
          break;
        }
        await input.remindEnvelope(envelopeId, undefined, undefined, input.targetSlug, input.expectedSessionId);
        if (!input.isScopeCurrent()) {
          record({ envelopeId, status: 'sent', remindedSignerCount: emailDue.length });
          abortRemainingFrom(i + 1);
          break;
        }
        record({ envelopeId, status: 'sent', remindedSignerCount: emailDue.length });
        continue;
      }

      let remindedThisEnvelope = 0;
      let firstSignerError: unknown = null;
      let rateLimitedError: unknown = null;
      let abortedMidEnvelope = false;

      for (const signer of emailDue) {
        if (!input.isScopeCurrent()) {
          abortedMidEnvelope = true;
          if (remindedThisEnvelope > 0) {
            aborted = true;
            record({
              envelopeId,
              status: 'aborted',
              remindedSignerCount: remindedThisEnvelope,
            });
            abortRemainingFrom(i + 1);
          } else {
            abortRemainingFrom(i);
          }
          break;
        }
        try {
          await input.remindEnvelope(envelopeId, signer.id, undefined, input.targetSlug, input.expectedSessionId);
          remindedThisEnvelope += 1;
        } catch (signerErr) {
          if (isSessionFenceError(signerErr)) {
            abortedBySessionError = true;
            abortedMidEnvelope = true;
            const errMsg = formatErr(signerErr);
            if (remindedThisEnvelope > 0) {
              aborted = true;
              record({
                envelopeId,
                status: 'aborted',
                remindedSignerCount: remindedThisEnvelope,
                errorMessage: errMsg,
              });
              abortRemainingFrom(i + 1, errMsg);
            } else {
              abortRemainingFrom(i, errMsg);
            }
            break;
          }
          if (isRemindRateLimitedError(signerErr)) {
            if (rateLimitedError === null) rateLimitedError = signerErr;
            continue;
          }
          if (firstSignerError === null) firstSignerError = signerErr;
        }
      }

      if (abortedMidEnvelope) {
        break;
      }

      if (firstSignerError !== null) {
        record({
          envelopeId,
          status: 'error',
          remindedSignerCount: remindedThisEnvelope,
          errorMessage: formatErr(firstSignerError),
        });
      } else if (remindedThisEnvelope === 0 && rateLimitedError !== null) {
        record({
          envelopeId,
          status: 'error',
          remindedSignerCount: 0,
          errorMessage: formatErr(rateLimitedError),
        });
      } else {
        record({
          envelopeId,
          status: 'sent',
          remindedSignerCount: remindedThisEnvelope,
        });
      }
    } catch (err) {
      if (isSessionFenceError(err)) {
        abortedBySessionError = true;
        abortRemainingFrom(i, formatErr(err));
        break;
      }
      if (!input.isScopeCurrent()) {
        abortRemainingFrom(i);
        break;
      }
      record({
        envelopeId,
        status: 'error',
        remindedSignerCount: 0,
        errorMessage: formatErr(err),
      });
    }
  }

  return {
    results,
    sentCount,
    skippedCount,
    errorCount,
    abortedCount,
    aborted,
    abortedBySessionError,
  };
}
