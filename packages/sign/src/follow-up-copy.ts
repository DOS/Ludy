// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic Vietnamese/English copy builders for multi-party Zalo group progress updates
// and private 1-to-1 per-signer follow-up nudges (#12009, Wave 39D Slice 115).
// Zero external dependencies, browser/Node safe, 100% AI-off parity, strict zero-token-leak invariant.

export const CONFIDENTIAL_FOLLOW_UP_SOURCE_KINDS = ['hr_contract', 'meeting_minutes'] as const;

export const IN_FLIGHT_FOLLOW_UP_STATUSES = ['sent', 'in_progress', 'partially_signed'] as const;

export type FollowUpLocale = 'vi' | 'en';
export type FollowUpRoutingMode = 'parallel' | 'sequential';
export type FollowUpSignerRole = 'signer' | 'approver' | 'cc';
export type FollowUpSignerStatus =
  | 'waiting'
  | 'pending'
  | 'viewed'
  | 'signed'
  | 'declined'
  | 'voided'
  | 'expired';

export interface FollowUpSignerInput {
  readonly id?: string | undefined;
  readonly name: string;
  readonly roleLabel?: string | null | undefined;
  readonly signerRole?: FollowUpSignerRole | string | undefined;
  readonly routingOrder?: number | undefined;
  readonly status: FollowUpSignerStatus | string;
}

export interface SafeGroupProgressMessageInput {
  readonly envelopeTitle: string;
  readonly signers: readonly FollowUpSignerInput[];
  readonly routingMode?: FollowUpRoutingMode | undefined;
  readonly sourceKind?: string | null | undefined;
  readonly dueDateText?: string | null | undefined;
  readonly locale?: FollowUpLocale | undefined;
}

export interface SafeGroupProgressMessageResult {
  readonly allowed: boolean;
  readonly blockedReason: 'confidential' | 'no_actionable_signers' | null;
  readonly text: string;
  readonly signedCount: number;
  readonly totalCount: number;
  readonly pendingCount: number;
  readonly completedNames: readonly string[];
  readonly pendingNames: readonly string[];
}

export interface IndividualSignerNudgeInput {
  readonly envelopeTitle: string;
  readonly signerName: string;
  readonly roleLabel?: string | null | undefined;
  readonly signingUrl?: string | null | undefined;
  readonly dueDateText?: string | null | undefined;
  readonly requireEmailOtp?: boolean | undefined;
  readonly isCurrentTurn?: boolean | undefined;
  readonly signerStatus?: FollowUpSignerStatus | string | undefined;
  readonly locale?: FollowUpLocale | undefined;
}

export interface IndividualSignerNudgeResult {
  readonly privateLabel: string;
  readonly warningNotice: string;
  readonly text: string;
}

const SIGNING_PATH_PATTERN = /(?:https?:\/\/\S*)?\/-\/sign\S*/gi;
const HTTP_URL_PATTERN = /\bhttps?:\/\/\S+/gi;
const FRAGMENT_TOKEN_PATTERN = /#[A-Za-z0-9_-]{12,}/g;
const QUERY_TOKEN_PATTERN = /\b(?:token|access_token|sign_token|sig)\s*[:=]\s*\S+/gi;
const OTP_PIN_VALUE_PATTERN =
  /\b(?:mã\s*otp|mã\s*pin|otp|pin)\b\s*(?:là|is|[:=#-])?\s*(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{4,16}\b/gi;

export function isConfidentialFollowUpSourceKind(sourceKind: string | null | undefined): boolean {
  return sourceKind === 'hr_contract' || sourceKind === 'meeting_minutes';
}

export function isPendingFollowUpStatus(status: string): boolean {
  return status === 'pending' || status === 'viewed' || status === 'waiting';
}

export function isCurrentTurnSequentialSigner(status: string): boolean {
  return status === 'pending' || status === 'viewed';
}

export function isInFlightFollowUpEnvelopeStatus(status: string): boolean {
  return status === 'sent' || status === 'in_progress' || status === 'partially_signed';
}

/**
 * Returns true when an envelope is an in-flight multi-signer envelope (2+ actionable signers
 * with at least 1 pending signer) eligible for the Quick Follow-Up card.
 */
export function isMultiSignerFollowUpEligible(input: {
  readonly status: string;
  readonly signers: readonly FollowUpSignerInput[];
}): boolean {
  if (!isInFlightFollowUpEnvelopeStatus(input.status)) return false;
  const actionable = input.signers.filter((s) => s.signerRole !== 'cc');
  if (actionable.length < 2) return false;
  return actionable.some((s) => isPendingFollowUpStatus(s.status));
}

/**
 * Checks whether a message contains any signing URL, HTTP link, URL-fragment token,
 * query token, or explicit OTP/PIN secret pattern.
 */
export function containsSensitiveSigningLeak(text: string): boolean {
  return (
    /(?:https?:\/\/\S*)?\/-\/sign\S*/i.test(text) ||
    /\bhttps?:\/\/\S+/i.test(text) ||
    /#[A-Za-z0-9_-]{12,}/.test(text) ||
    /\b(?:token|access_token|sign_token|sig)\s*[:=]\s*\S+/i.test(text) ||
    /\b(?:mã\s*otp|mã\s*pin|otp|pin)\b\s*(?:là|is|[:=#-])?\s*(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{4,16}\b/i.test(text)
  );
}

function sanitizeOneLine(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}{}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function sanitizeGroupSafeText(raw: string | null | undefined): string {
  const cleaned = sanitizeOneLine(raw);
  if (!cleaned) return '';
  return cleaned
    .replace(SIGNING_PATH_PATTERN, ' ')
    .replace(HTTP_URL_PATTERN, ' ')
    .replace(FRAGMENT_TOKEN_PATTERN, ' ')
    .replace(QUERY_TOKEN_PATTERN, ' ')
    .replace(OTP_PIN_VALUE_PATTERN, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function sanitizePrivateSigningUrl(rawUrl: string | null | undefined): string {
  if (!rawUrl) return '';
  return rawUrl
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}{}\r\n]/gu, '')
    .trim();
}

interface OrderedActionableSigner {
  readonly signer: FollowUpSignerInput;
  readonly index: number;
  readonly displayName: string;
  readonly displayRole: string;
}

function orderActionableSigners(
  signers: readonly FollowUpSignerInput[],
  routingMode: FollowUpRoutingMode,
  fallbackSignerLabel: string,
): readonly OrderedActionableSigner[] {
  const indexed: OrderedActionableSigner[] = [];
  for (let i = 0; i < signers.length; i += 1) {
    const signer = signers[i];
    if (!signer || signer.signerRole === 'cc') continue;
    const displayName = sanitizeGroupSafeText(signer.name) || `${fallbackSignerLabel} ${indexed.length + 1}`;
    const displayRole = sanitizeGroupSafeText(signer.roleLabel);
    indexed.push({ signer, index: i, displayName, displayRole });
  }

  if (routingMode === 'sequential') {
    indexed.sort((a, b) => {
      const orderA = typeof a.signer.routingOrder === 'number' ? a.signer.routingOrder : Number.MAX_SAFE_INTEGER;
      const orderB = typeof b.signer.routingOrder === 'number' ? b.signer.routingOrder : Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
      return a.index - b.index;
    });
  }

  return indexed;
}

function formatSignerLabel(item: OrderedActionableSigner): string {
  return item.displayRole ? `${item.displayName} (${item.displayRole})` : item.displayName;
}

/**
 * Builds a deterministic, zero-token-leak progress update safe to paste into a Zalo group chat.
 * Lists ONLY envelope title, overall progress, completed signer names/roles, pending signer names/roles,
 * and due date if set. Refuses confidential hr_contract and meeting_minutes envelopes.
 */
export function buildSafeGroupProgressMessage(
  input: SafeGroupProgressMessageInput,
): SafeGroupProgressMessageResult {
  const locale: FollowUpLocale = input.locale === 'en' ? 'en' : 'vi';
  const routingMode: FollowUpRoutingMode = input.routingMode === 'sequential' ? 'sequential' : 'parallel';
  const fallbackSignerLabel = locale === 'en' ? 'Signer' : 'Người ký';
  const actionable = orderActionableSigners(input.signers, routingMode, fallbackSignerLabel);

  const completed = actionable.filter((item) => item.signer.status === 'signed');
  const pending = actionable.filter((item) => isPendingFollowUpStatus(item.signer.status));
  const completedNames = completed.map(formatSignerLabel);
  const pendingNames = pending.map(formatSignerLabel);

  if (isConfidentialFollowUpSourceKind(input.sourceKind)) {
    return {
      allowed: false,
      blockedReason: 'confidential',
      text: '',
      signedCount: completed.length,
      totalCount: actionable.length,
      pendingCount: pending.length,
      completedNames,
      pendingNames,
    };
  }

  if (actionable.length === 0) {
    return {
      allowed: false,
      blockedReason: 'no_actionable_signers',
      text: '',
      signedCount: 0,
      totalCount: 0,
      pendingCount: 0,
      completedNames: [],
      pendingNames: [],
    };
  }

  const safeTitle =
    sanitizeGroupSafeText(input.envelopeTitle) || (locale === 'en' ? 'Signing document' : 'Tài liệu ký kết');
  const safeDueDate = sanitizeGroupSafeText(input.dueDateText);

  const blocks: string[] = [];
  if (locale === 'en') {
    const modeLabel = routingMode === 'sequential' ? 'Sequential signing' : 'Parallel signing';
    const headerLines = [
      `Signing progress update: "${safeTitle}"`,
      `Progress: ${completed.length}/${actionable.length} signed (${modeLabel})`,
    ];
    if (safeDueDate) {
      headerLines.push(`Due date: ${safeDueDate}`);
    }
    blocks.push(headerLines.join('\n'));

    if (completed.length > 0) {
      blocks.push(['Signed:', ...completed.map((item) => `- ${formatSignerLabel(item)}`)].join('\n'));
    }

    if (pending.length > 0) {
      const pendingLines = pending.map((item) => {
        const base = `- ${formatSignerLabel(item)}`;
        if (routingMode === 'sequential') {
          return isCurrentTurnSequentialSigner(item.signer.status)
            ? `${base} (current turn)`
            : `${base} (waiting in queue)`;
        }
        return base;
      });
      blocks.push(['Pending:', ...pendingLines].join('\n'));
    }

    blocks.push(
      'Note: This group summary omits private signing links, OTPs, and PINs. Each signer should open their private 1-to-1 link or email invitation.',
    );
  } else {
    const modeLabel = routingMode === 'sequential' ? 'Ký tuần tự' : 'Ký song song';
    const headerLines = [
      `Cập nhật tiến độ ký: "${safeTitle}"`,
      `Tiến độ: ${completed.length}/${actionable.length} người đã ký (${modeLabel})`,
    ];
    if (safeDueDate) {
      headerLines.push(`Hạn ký: ${safeDueDate}`);
    }
    blocks.push(headerLines.join('\n'));

    if (completed.length > 0) {
      blocks.push(['Đã ký:', ...completed.map((item) => `- ${formatSignerLabel(item)}`)].join('\n'));
    }

    if (pending.length > 0) {
      const pendingLines = pending.map((item) => {
        const base = `- ${formatSignerLabel(item)}`;
        if (routingMode === 'sequential') {
          return isCurrentTurnSequentialSigner(item.signer.status)
            ? `${base} (đến lượt ký)`
            : `${base} (chờ lượt sau)`;
        }
        return base;
      });
      blocks.push(['Đang chờ ký:', ...pendingLines].join('\n'));
    }

    blocks.push(
      'Lưu ý: Tin nhắn nhóm không kèm liên kết ký riêng hoặc mã OTP/PIN. Mỗi người ký vui lòng mở liên kết riêng đã nhận qua tin nhắn 1-1 hoặc email.',
    );
  }

  const text = blocks.join('\n\n').trim();
  return {
    allowed: true,
    blockedReason: null,
    text,
    signedCount: completed.length,
    totalCount: actionable.length,
    pendingCount: pending.length,
    completedNames,
    pendingNames,
  };
}

/**
 * Builds a deterministic 1-to-1 private follow-up nudge for an individual signer,
 * paired with an explicit "do not post in group" label and warning notice.
 */
export function buildIndividualSignerNudge(input: IndividualSignerNudgeInput): IndividualSignerNudgeResult {
  const locale: FollowUpLocale = input.locale === 'en' ? 'en' : 'vi';
  const cleanName = sanitizeOneLine(input.signerName) || (locale === 'en' ? 'Signer' : 'Quý khách');
  const cleanRole = sanitizeOneLine(input.roleLabel);
  const cleanTitle = sanitizeOneLine(input.envelopeTitle) || (locale === 'en' ? 'Signing document' : 'Tài liệu ký kết');
  const cleanUrl = sanitizePrivateSigningUrl(input.signingUrl);
  const cleanDueDate = sanitizeOneLine(input.dueDateText);

  const privateLabel =
    locale === 'en'
      ? `Send privately to ${cleanName} (do not post in group)`
      : `Gửi riêng cho ${cleanName} (không gửi vào nhóm)`;

  const warningNotice =
    locale === 'en'
      ? `Private 1-to-1 follow-up for ${cleanName}. Never paste a personal signing link into a Zalo group chat.`
      : `Tin nhắn gửi riêng 1-1 cho ${cleanName}. Tuyệt đối không dán liên kết ký cá nhân vào nhóm Zalo.`;

  const addressee = cleanRole ? `${cleanName} (${cleanRole})` : cleanName;
  const isWaitingInQueue = input.signerStatus === 'waiting';

  if (locale === 'en') {
    const blocks: string[] = [`Hi ${addressee},`];
    if (isWaitingInQueue) {
      blocks.push(
        `Heads-up that "${cleanTitle}" is currently in sequential signing. Once the preceding signer completes their turn, you will receive your private signing link automatically.`,
      );
    } else {
      const turnSentence = input.isCurrentTurn
        ? `It is now your turn to review and sign "${cleanTitle}".`
        : `Gentle reminder to review and sign "${cleanTitle}".`;

      if (cleanUrl) {
        blocks.push(
          `${turnSentence} Please use your private signing link below (do not forward to group chats):\n${cleanUrl}`,
        );
      } else {
        blocks.push(
          `${turnSentence} Please open the private signing link sent to your email or reply here if you need a fresh link.`,
        );
      }
    }

    const notes: string[] = [];
    if (cleanDueDate) {
      notes.push(`Signing deadline: ${cleanDueDate}.`);
    }
    if (input.requireEmailOtp && !isWaitingInQueue) {
      notes.push('When opening the document, enter the 6-digit OTP sent to your registered email.');
    }
    if (notes.length > 0) {
      blocks.push(`Note: ${notes.join(' ')}`);
    }
    blocks.push('Thank you for your cooperation.');
    return { privateLabel, warningNotice, text: blocks.join('\n\n').trim() };
  }

  const blocks: string[] = [`Chào ${addressee},`];
  if (isWaitingInQueue) {
    blocks.push(
      `Xin thông báo trước tài liệu "${cleanTitle}" đang trong quy trình ký tuần tự. Khi người ký trước hoàn tất, hệ thống sẽ tự động gửi liên kết ký riêng cho Anh/Chị.`,
    );
  } else {
    const turnSentence = input.isCurrentTurn
      ? `Hiện đã đến lượt Anh/Chị xem và ký tài liệu "${cleanTitle}".`
      : `Xin nhắc nhẹ Anh/Chị xem và hoàn tất ký tài liệu "${cleanTitle}".`;

    if (cleanUrl) {
      blocks.push(`${turnSentence} Vui lòng mở liên kết ký riêng dưới đây (không chuyển tiếp vào nhóm):\n${cleanUrl}`);
    } else {
      blocks.push(
        `${turnSentence} Vui lòng mở liên kết ký riêng đã nhận qua email hoặc nhắn lại nếu Anh/Chị cần gửi lại liên kết mới.`,
      );
    }
  }

  const notes: string[] = [];
  if (cleanDueDate) {
    notes.push(`Hạn ký: ${cleanDueDate}.`);
  }
  if (input.requireEmailOtp && !isWaitingInQueue) {
    notes.push('Khi mở tài liệu, vui lòng nhập mã OTP 6 chữ số được gửi tới email đã đăng ký.');
  }
  if (notes.length > 0) {
    blocks.push(`Lưu ý: ${notes.join(' ')}`);
  }
  blocks.push('Cảm ơn Anh/Chị đã phối hợp!');

  return {
    privateLabel,
    warningNotice,
    text: blocks.join('\n\n').trim(),
  };
}
