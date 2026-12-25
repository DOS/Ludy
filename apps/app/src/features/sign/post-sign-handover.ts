// SPDX-License-Identifier: AGPL-3.0-only
// Wave 50B (Slice 170, #12860): Pure deterministic post-sign handover checklist and
// formal VI/EN Email & concise Zalo composer for completed eSign envelopes.
// Zero React imports, zero network calls, 100% deterministic / AI-off, and strict
// confidential exclusion of hr_contract and meeting_minutes details from Zalo copy.
import { buildPublicVerifyUrl } from '../../lib/sign-hash.ts';
import {
  SIGN_ZALO_DRAFT_MAX,
  isConfidentialSignSourceKind,
} from '../../lib/sign-zalo-handoff.ts';
import { redactCoverSheetText } from './envelope-cover-sheet.ts';
import {
  buildVerifyQrUrl,
  formatShortSha256,
  normalizeVerifySha256,
} from './verify-fragment.ts';

export type PostSignHandoverLocale = 'vi' | 'en';

export type PostSignHandoverDeliverableId =
  | 'signed_pdf'
  | 'sha256_seal'
  | 'audit_certificate'
  | 'filing_cover_sheet'
  | 'public_verify_url';

export const POST_SIGN_HANDOVER_DELIVERABLE_IDS: readonly PostSignHandoverDeliverableId[] = [
  'signed_pdf',
  'sha256_seal',
  'audit_certificate',
  'filing_cover_sheet',
  'public_verify_url',
];

const VN_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}{}]/gu;
const CERTIFICATE_CODE_RE = /^[A-Z0-9][A-Z0-9-]{3,63}$/;
const DASH_NORMALIZE_RE = /[\u2013\u2014]/g;

const TITLE_MAX_CHARS = 200;
const ORG_MAX_CHARS = 120;
const NAME_MAX_CHARS = 100;
const NOTE_MAX_CHARS = 300;
const MAX_LISTED_PARTIES = 6;

export interface PostSignHandoverEnvelopeInput {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly sourceKind: string;
  readonly sealStatus?: string | null | undefined;
  readonly sealedFileId?: string | null | undefined;
  readonly certificateFileId?: string | null | undefined;
  readonly certificateCode?: string | null | undefined;
  readonly sealedSha256?: string | null | undefined;
  readonly sourceSha256?: string | null | undefined;
  readonly certificateSha256?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly pageCount?: number | null | undefined;
}

export interface PostSignHandoverSignerInput {
  readonly id: string;
  readonly name: string;
  readonly roleLabel?: string | null | undefined;
  readonly signerRole?: string | null | undefined;
  readonly status?: string | null | undefined;
  readonly signedAt?: string | null | undefined;
}

export type PostSignHandoverDeliverableStatus =
  | 'ready'
  | 'pending'
  | 'failed'
  | 'not_applicable';

export interface PostSignHandoverDeliverable {
  readonly id: PostSignHandoverDeliverableId;
  readonly ready: boolean;
  readonly status: PostSignHandoverDeliverableStatus;
  readonly detail: string | null;
}

export interface PostSignHandoverModel {
  readonly envelopeId: string;
  readonly contractTitle: string;
  readonly contractCode: string | null;
  readonly orgName: string | null;
  readonly sourceKind: string;
  readonly sealStatus: string | null;
  readonly isConfidential: boolean;
  readonly isExternalArchived: boolean;
  readonly isSealed: boolean;
  readonly hasAuditCertificate: boolean;
  readonly completedAtIct: string | null;
  readonly documentSha256: string | null;
  readonly shortSha256: string | null;
  readonly verifyUrl: string | null;
  readonly signedParties: readonly string[];
  readonly omittedPartiesCount: number;
  readonly deliverables: readonly PostSignHandoverDeliverable[];
  readonly readyCount: number;
  readonly totalCount: number;
}

export interface BuildPostSignHandoverModelInput {
  readonly envelope: PostSignHandoverEnvelopeInput;
  readonly signers?: readonly PostSignHandoverSignerInput[] | null | undefined;
  readonly orgName?: string | null | undefined;
  readonly origin?: string | null | undefined;
  readonly locale?: PostSignHandoverLocale | undefined;
}

export interface PostSignHandoverEmailOptions {
  readonly locale: PostSignHandoverLocale;
  readonly recipientName?: string | null | undefined;
  readonly customNote?: string | null | undefined;
  readonly selectedDeliverables?: ReadonlySet<PostSignHandoverDeliverableId> | null | undefined;
}

export interface PostSignHandoverEmailMessage {
  readonly subject: string;
  readonly body: string;
  readonly fullText: string;
}

export interface PostSignHandoverZaloOptions {
  readonly locale: PostSignHandoverLocale;
  readonly recipientName?: string | null | undefined;
  readonly customNote?: string | null | undefined;
  readonly includeConfidentialDetails?: boolean | undefined;
  readonly maxLength?: number | undefined;
}

export interface PostSignHandoverZaloMessage {
  readonly text: string;
  readonly confidentialRedacted: boolean;
  readonly length: number;
  readonly maxLength: number;
  readonly fits: boolean;
}

/** Returns true for confidential envelope kinds whose details must not be leaked into Zalo copy by default. */
export function isPostSignHandoverConfidential(sourceKind: string | null | undefined): boolean {
  return isConfidentialSignSourceKind(typeof sourceKind === 'string' ? sourceKind.trim() : '');
}

/** Neutralizes untrusted single-line text: redacts secrets/links, strips control/invisible chars and braces. */
export function sanitizeHandoverText(
  value: string | null | undefined,
  maxLength = TITLE_MAX_CHARS,
): string {
  if (typeof value !== 'string') return '';
  const redacted = redactCoverSheetText(value);
  const cleaned = redacted
    .normalize('NFC')
    .replace(DASH_NORMALIZE_RE, '-')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

/** Neutralizes optional multiline handover notes while preserving clean paragraph breaks. */
export function sanitizeHandoverNote(
  value: string | null | undefined,
  maxLength = NOTE_MAX_CHARS,
): string {
  if (typeof value !== 'string') return '';
  const redacted = redactCoverSheetText(value);
  const normalized = redacted
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(DASH_NORMALIZE_RE, '-')
    .split('\n')
    .map((line) => line.replace(CONTROL_CHARS_RE, ' ').replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();
  if (!normalized) return '';
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function normalizeContractCode(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  return CERTIFICATE_CODE_RE.test(upper) ? upper : null;
}

/** Formats an ISO timestamp in ICT (Asia/Ho_Chi_Minh, GMT+7). */
export function formatPostSignHandoverTimestamp(
  iso: string | null | undefined,
  locale: PostSignHandoverLocale = 'vi',
): string | null {
  if (typeof iso !== 'string' || !iso.trim()) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  const parts = new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-GB', {
    timeZone: VN_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(parsed);

  const byType = new Map<string, string>();
  for (const part of parts) {
    byType.set(part.type, part.value);
  }
  const day = byType.get('day');
  const month = byType.get('month');
  const year = byType.get('year');
  const hour = byType.get('hour');
  const minute = byType.get('minute');
  if (!day || !month || !year || !hour || !minute) return null;
  return `${day}/${month}/${year} ${hour}:${minute} (GMT+7)`;
}

/**
 * Builds a safe public verification URL using http(s) origin only.
 * Prefers the offline SHA-256 fragment URL (`/-/sign/verify#sha256=<64-hex>`),
 * falling back to the certificate-code public verify URL if available.
 */
export function buildPostSignHandoverVerifyUrl(
  origin: string | null | undefined,
  sha256: string | null | undefined,
  certificateCode?: string | null | undefined,
): string | null {
  if (typeof origin !== 'string') return null;
  const qrUrl = buildVerifyQrUrl(origin, sha256);
  if (qrUrl) return qrUrl;

  const cleanCode = normalizeContractCode(certificateCode);
  if (!cleanCode) return null;
  const trimmedOrigin = origin.trim();
  if (!trimmedOrigin) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmedOrigin);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (!parsed.origin || parsed.origin === 'null') return null;
  return buildPublicVerifyUrl(cleanCode, parsed.origin);
}

/** Builds the deterministic post-sign handover checklist model for a completed envelope. */
export function buildPostSignHandoverModel(
  input: BuildPostSignHandoverModelInput,
): PostSignHandoverModel {
  const locale: PostSignHandoverLocale = input.locale === 'en' ? 'en' : 'vi';
  const fallbackTitle = locale === 'en' ? 'Signed document' : 'Tài liệu đã ký';
  const contractTitle = sanitizeHandoverText(input.envelope.title, TITLE_MAX_CHARS) || fallbackTitle;
  const contractCode = normalizeContractCode(input.envelope.certificateCode);
  const orgName = sanitizeHandoverText(input.orgName, ORG_MAX_CHARS) || null;
  const sourceKind =
    typeof input.envelope.sourceKind === 'string' ? input.envelope.sourceKind.trim() : '';
  const sealStatus =
    typeof input.envelope.sealStatus === 'string' && input.envelope.sealStatus.trim()
      ? input.envelope.sealStatus.trim()
      : null;
  const isConfidential = isPostSignHandoverConfidential(sourceKind);
  const isExternalArchived = sourceKind === 'external_archived';
  const isSealed =
    !isExternalArchived &&
    (sealStatus === 'sealed' || Boolean(input.envelope.sealedFileId));

  // Only a valid sealed PDF digest counts as the SHA-256 seal; never present sourceSha256 as a seal hash.
  const sealedSha256 = isExternalArchived
    ? null
    : normalizeVerifySha256(input.envelope.sealedSha256);
  const documentSha256 = sealedSha256;
  const shortSha256 = documentSha256 ? formatShortSha256(documentSha256, 12) : null;

  const resolvedOrigin =
    input.origin ?? (typeof window !== 'undefined' ? window.location.origin : null);
  const verifyUrl = isExternalArchived
    ? null
    : buildPostSignHandoverVerifyUrl(resolvedOrigin, sealedSha256, contractCode);

  const completedAtIct = formatPostSignHandoverTimestamp(input.envelope.completedAt, locale);

  const allSignedNames: string[] = [];
  const seenNames = new Set<string>();
  for (const signer of input.signers ?? []) {
    if (signer.signerRole === 'cc' || signer.signerRole === 'approver') continue;
    if (signer.status && signer.status !== 'signed') continue;
    const cleanName = sanitizeHandoverText(signer.name, NAME_MAX_CHARS);
    if (!cleanName || seenNames.has(cleanName)) continue;
    seenNames.add(cleanName);
    allSignedNames.push(cleanName);
  }
  const signedParties = allSignedNames.slice(0, MAX_LISTED_PARTIES);
  const omittedPartiesCount = Math.max(0, allSignedNames.length - signedParties.length);

  const hasAuditCertificate =
    !isExternalArchived &&
    Boolean(
      input.envelope.certificateFileId ||
        normalizeVerifySha256(input.envelope.certificateSha256) ||
        contractCode ||
        sealStatus === 'sealed',
    );
  const hasFilingCoverSheet = input.envelope.status === 'completed';

  const unreadySealStatus: PostSignHandoverDeliverableStatus = isExternalArchived
    ? 'not_applicable'
    : sealStatus === 'failed'
      ? 'failed'
      : 'pending';

  const deliverables: PostSignHandoverDeliverable[] = [
    {
      id: 'signed_pdf',
      ready: isSealed,
      status: isSealed ? 'ready' : unreadySealStatus,
      detail:
        isSealed && typeof input.envelope.pageCount === 'number' && input.envelope.pageCount > 0
          ? `${input.envelope.pageCount}p`
          : null,
    },
    {
      id: 'sha256_seal',
      ready: documentSha256 !== null,
      status: documentSha256 !== null ? 'ready' : unreadySealStatus,
      detail: shortSha256,
    },
    {
      id: 'audit_certificate',
      ready: hasAuditCertificate,
      status: hasAuditCertificate ? 'ready' : unreadySealStatus,
      detail: hasAuditCertificate ? contractCode : null,
    },
    {
      id: 'filing_cover_sheet',
      ready: hasFilingCoverSheet,
      status: hasFilingCoverSheet ? 'ready' : 'pending',
      detail: 'A4',
    },
    {
      id: 'public_verify_url',
      ready: verifyUrl !== null,
      status: verifyUrl !== null ? 'ready' : unreadySealStatus,
      detail: verifyUrl,
    },
  ];

  const readyCount = deliverables.filter((item) => item.ready).length;

  return {
    envelopeId: input.envelope.id,
    contractTitle,
    contractCode,
    orgName,
    sourceKind,
    sealStatus,
    isConfidential,
    isExternalArchived,
    isSealed,
    hasAuditCertificate,
    completedAtIct,
    documentSha256,
    shortSha256,
    verifyUrl,
    signedParties,
    omittedPartiesCount,
    deliverables,
    readyCount,
    totalCount: deliverables.length,
  };
}

function deliverableLineForEmail(
  item: PostSignHandoverDeliverable,
  locale: PostSignHandoverLocale,
): string {
  if (locale === 'en') {
    switch (item.id) {
      case 'signed_pdf':
        return '- Signed & sealed PDF copy';
      case 'sha256_seal':
        return item.detail
          ? `- SHA-256 integrity seal: ${item.detail}`
          : '- SHA-256 integrity seal';
      case 'audit_certificate':
        return item.detail
          ? `- Audit Certificate (Code: ${item.detail})`
          : '- Audit Certificate';
      case 'filing_cover_sheet':
        return '- A4 Physical Filing Cover Sheet for accounting archive';
      case 'public_verify_url':
        return item.detail
          ? `- Public verification link: ${item.detail}`
          : '- Public verification link';
    }
  }

  switch (item.id) {
    case 'signed_pdf':
      return '- Bản PDF đã hoàn tất ký và niêm phong';
    case 'sha256_seal':
      return item.detail
        ? `- Mã băm đối chiếu SHA-256: ${item.detail}`
        : '- Mã băm đối chiếu SHA-256';
    case 'audit_certificate':
      return item.detail
        ? `- Chứng chỉ kiểm toán (Mã: ${item.detail})`
        : '- Chứng chỉ kiểm toán';
    case 'filing_cover_sheet':
      return '- Phiếu lưu hồ sơ giấy khổ A4 cho kế toán';
    case 'public_verify_url':
      return item.detail
        ? `- Liên kết xác thực công khai: ${item.detail}`
        : '- Liên kết xác thực công khai';
  }
}

/** Builds a formal VI or EN post-sign handover email (subject, body, and combined copy text). */
export function buildPostSignHandoverEmail(
  model: PostSignHandoverModel,
  options: PostSignHandoverEmailOptions,
): PostSignHandoverEmailMessage {
  const locale: PostSignHandoverLocale = options.locale === 'en' ? 'en' : 'vi';
  const recipient = sanitizeHandoverText(options.recipientName, NAME_MAX_CHARS);
  const note = sanitizeHandoverNote(options.customNote, NOTE_MAX_CHARS);
  const selected = options.selectedDeliverables;

  const includedDeliverables = model.deliverables.filter((item) => {
    if (!item.ready) return false;
    if (!selected) return true;
    return selected.has(item.id);
  });

  const codeSuffix = model.contractCode ? ` [${model.contractCode}]` : '';

  if (locale === 'en') {
    const subject = `Handover of completed document: ${model.contractTitle}${codeSuffix}`;
    const blocks: string[] = [
      recipient ? `Dear ${recipient},` : 'Dear Partner,',
      `We are pleased to confirm that "${model.contractTitle}" has been fully signed and completed.`,
    ];

    const metaLines: string[] = [];
    if (model.contractCode) {
      metaLines.push(`- Reference code: ${model.contractCode}`);
    }
    if (model.completedAtIct) {
      metaLines.push(`- Completed at: ${model.completedAtIct}`);
    }
    if (model.signedParties.length > 0) {
      const more =
        model.omittedPartiesCount > 0 ? ` (+${model.omittedPartiesCount} more)` : '';
      metaLines.push(`- Signed by: ${model.signedParties.join(', ')}${more}`);
    }
    if (metaLines.length > 0) {
      blocks.push(metaLines.join('\n'));
    }

    if (includedDeliverables.length > 0) {
      blocks.push(
        [
          'Handover deliverables:',
          ...includedDeliverables.map((item) => deliverableLineForEmail(item, 'en')),
        ].join('\n'),
      );
    }

    if (note) {
      blocks.push(`Additional note:\n${note}`);
    }

    blocks.push(
      model.orgName
        ? `Please keep this package for your records and let us know if you need anything else.\n\nBest regards,\n${model.orgName}`
        : 'Please keep this package for your records and let us know if you need anything else.\n\nBest regards,',
    );

    const body = blocks.join('\n\n');
    return {
      subject,
      body,
      fullText: `Subject: ${subject}\n\n${body}`,
    };
  }

  const subject = `Bàn giao hồ sơ đã hoàn tất ký: ${model.contractTitle}${codeSuffix}`;
  const blocks: string[] = [
    recipient ? `Kính gửi ${recipient},` : 'Kính gửi Quý Đối tác,',
    `Chúng tôi xin thông báo hồ sơ "${model.contractTitle}" đã được các bên hoàn tất ký kết.`,
  ];

  const metaLines: string[] = [];
  if (model.contractCode) {
    metaLines.push(`- Mã hồ sơ: ${model.contractCode}`);
  }
  if (model.completedAtIct) {
    metaLines.push(`- Thời điểm hoàn tất: ${model.completedAtIct}`);
  }
  if (model.signedParties.length > 0) {
    const more =
      model.omittedPartiesCount > 0 ? ` (+${model.omittedPartiesCount} bên khác)` : '';
    metaLines.push(`- Các bên đã ký: ${model.signedParties.join(', ')}${more}`);
  }
  if (metaLines.length > 0) {
    blocks.push(metaLines.join('\n'));
  }

  if (includedDeliverables.length > 0) {
    blocks.push(
      [
        'Hồ sơ bàn giao kèm theo:',
        ...includedDeliverables.map((item) => deliverableLineForEmail(item, 'vi')),
      ].join('\n'),
    );
  }

  if (note) {
    blocks.push(`Ghi chú bàn giao:\n${note}`);
  }

  blocks.push(
    model.orgName
      ? `Vui lòng lưu trữ bộ hồ sơ để đối chiếu khi cần. Nếu cần hỗ trợ thêm, Anh/Chị vui lòng phản hồi lại email này.\n\nTrân trọng,\n${model.orgName}`
      : 'Vui lòng lưu trữ bộ hồ sơ để đối chiếu khi cần. Nếu cần hỗ trợ thêm, Anh/Chị vui lòng phản hồi lại email này.\n\nTrân trọng,',
  );

  const body = blocks.join('\n\n');
  return {
    subject,
    body,
    fullText: `Tiêu đề: ${subject}\n\n${body}`,
  };
}

/**
 * Builds a concise VI or EN Zalo handover message.
 * Strictly excludes confidential hr_contract and meeting_minutes document details by default.
 */
export function buildPostSignHandoverZalo(
  model: PostSignHandoverModel,
  options: PostSignHandoverZaloOptions,
): PostSignHandoverZaloMessage {
  const locale: PostSignHandoverLocale = options.locale === 'en' ? 'en' : 'vi';
  const maxLength = Math.max(200, Math.floor(options.maxLength ?? SIGN_ZALO_DRAFT_MAX));
  const recipient = sanitizeHandoverText(options.recipientName, NAME_MAX_CHARS);

  if (model.isConfidential && options.includeConfidentialDetails !== true) {
    const enStatusLine = model.isSealed
      ? 'Your confidential document has been fully signed and sealed.'
      : model.isExternalArchived
        ? 'Your confidential document has been archived.'
        : 'Your confidential document has been signed and completed.';
    const viStatusLine = model.isSealed
      ? 'Hồ sơ bảo mật đã được hoàn tất ký kết và niêm phong.'
      : model.isExternalArchived
        ? 'Hồ sơ bảo mật đã được lưu trữ.'
        : 'Hồ sơ bảo mật đã được hoàn tất ký kết.';

    const safeBlocks =
      locale === 'en'
        ? [
            recipient ? `Hi ${recipient},` : 'Hello,',
            enStatusLine,
            'For privacy protection, document details and files are not shared over Zalo. Please check your email or open Ludy to access the completed copy.',
            ...(model.orgName ? [`Best regards, ${model.orgName}`] : []),
          ]
        : [
            recipient ? `Chào ${recipient},` : 'Xin chào Anh/Chị,',
            viStatusLine,
            'Để bảo vệ thông tin riêng tư, chi tiết hồ sơ không gửi qua Zalo. Anh/Chị vui lòng kiểm tra email hoặc mở Ludy để xem bản hoàn tất.',
            ...(model.orgName ? [`Trân trọng, ${model.orgName}`] : []),
          ];

    const text = safeBlocks.join('\n\n');
    return {
      text,
      confidentialRedacted: true,
      length: text.length,
      maxLength,
      fits: text.length <= maxLength,
    };
  }

  const note = sanitizeHandoverNote(options.customNote, NOTE_MAX_CHARS);
  const blocks: string[] = [];

  if (locale === 'en') {
    blocks.push(recipient ? `Hi ${recipient},` : 'Hello,');
    blocks.push(
      model.isSealed
        ? `"${model.contractTitle}" is now fully signed and sealed.`
        : model.isExternalArchived
          ? `"${model.contractTitle}" has been archived for handover.`
          : `"${model.contractTitle}" has been completed.`,
    );
    const details: string[] = [];
    if (model.contractCode) details.push(`- Code: ${model.contractCode}`);
    if (model.completedAtIct) details.push(`- Completed: ${model.completedAtIct}`);
    if (model.shortSha256) details.push(`- SHA-256: ${model.shortSha256}`);
    if (model.verifyUrl) details.push(`- Verify: ${model.verifyUrl}`);
    if (details.length > 0) blocks.push(details.join('\n'));
    if (note) blocks.push(note);

    const closingCore =
      model.isSealed && model.hasAuditCertificate
        ? 'Signed PDF and Audit Certificate are ready for handover.'
        : model.isSealed
          ? 'The signed PDF is ready for handover.'
          : model.isExternalArchived
            ? 'The archived copy is ready for your records.'
            : 'The sealed copy is being finalized and will be shared once ready.';
    blocks.push(model.orgName ? `${closingCore} Thank you - ${model.orgName}` : `${closingCore} Thank you!`);
  } else {
    blocks.push(recipient ? `Chào ${recipient},` : 'Xin chào Anh/Chị,');
    blocks.push(
      model.isSealed
        ? `Hồ sơ "${model.contractTitle}" đã hoàn tất ký và niêm phong.`
        : model.isExternalArchived
          ? `Hồ sơ "${model.contractTitle}" đã được lưu trữ sẵn sàng bàn giao.`
          : `Hồ sơ "${model.contractTitle}" đã hoàn tất ký kết.`,
    );
    const details: string[] = [];
    if (model.contractCode) details.push(`- Mã hồ sơ: ${model.contractCode}`);
    if (model.completedAtIct) details.push(`- Hoàn tất: ${model.completedAtIct}`);
    if (model.shortSha256) details.push(`- SHA-256: ${model.shortSha256}`);
    if (model.verifyUrl) details.push(`- Xác thực: ${model.verifyUrl}`);
    if (details.length > 0) blocks.push(details.join('\n'));
    if (note) blocks.push(note);

    const closingCore =
      model.isSealed && model.hasAuditCertificate
        ? 'Bản PDF đã ký và Chứng chỉ kiểm toán đã sẵn sàng bàn giao.'
        : model.isSealed
          ? 'Bản PDF đã ký đã sẵn sàng bàn giao.'
          : model.isExternalArchived
            ? 'Bản lưu trữ đã sẵn sàng cho hồ sơ của Anh/Chị.'
            : 'Bản PDF niêm phong đang được hoàn tất và sẽ gửi lại ngay khi sẵn sàng.';
    blocks.push(
      model.orgName
        ? `${closingCore} Cảm ơn Anh/Chị - ${model.orgName}`
        : `${closingCore} Cảm ơn Anh/Chị!`,
    );
  }

  let text = blocks.join('\n\n');
  if (text.length > maxLength) {
    text = `${text.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
  }

  return {
    text,
    confidentialRedacted: false,
    length: text.length,
    maxLength,
    fits: text.length <= maxLength,
  };
}
