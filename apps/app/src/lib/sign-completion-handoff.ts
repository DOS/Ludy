// SPDX-License-Identifier: AGPL-3.0-only
// Pure builders for the completed contract verification certificate and handoff kit (eSign Slice 73, #8327).
// Zero React imports and zero network calls: the card in components/sign/sign-completion-handoff-kit.tsx turns the
// envelope detail it already has into a 1-page printable verification summary, copyable Zalo and email handoff
// messages for the accountant or the counterparty, and a deterministic handoff note that works with AI off.
// Every user-controlled string is cleaned of control characters and HTML-escaped before it enters the print document,
// and the verify link is only ever built from the certificate code through buildPublicVerifyUrl.
import { buildVerifyQrUrl } from '../features/sign/verify-fragment.ts';
import { safeQrSvgPath } from './qr-svg.ts';
import { buildPublicVerifyUrl } from './sign-hash.ts';

export type CompletionLocale = 'vi' | 'en';
export type CompletionHandoffChannel = 'zalo' | 'email';
export type CompletionHandoffAudience = 'accountant' | 'counterparty';

export interface CompletionEnvelopeLike {
  id: string;
  title: string;
  status: string;
  sealStatus: string | null;
  sourceKind: string;
  completedAt: string | null;
  sealedFileId: string | null;
  sealedSha256: string | null;
  certificateCode: string | null;
  certificateSha256?: string | null | undefined;
}

export interface CompletionSignerLike {
  id: string;
  name: string;
  roleLabel: string;
  signerRole: string;
  routingOrder: number;
  status: string;
  signedAt: string | null;
  otpVerifiedAt: string | null;
}

/** What a participant did: signers sign, approvers approve without signing (Slice approver ceremony). */
export type CompletionParticipantAction = 'sign' | 'approve';

export interface CompletionSignerRow {
  id: string;
  name: string;
  roleLabel: string;
  action: CompletionParticipantAction;
  signed: boolean;
  signedAtLabel: string | null;
  otpVerified: boolean;
}

export interface CompletionCertificateData {
  envelopeId: string;
  title: string;
  completedAtLabel: string | null;
  sealedSha256: string | null;
  certificateSha256: string | null;
  certificateCode: string | null;
  verifyUrl: string | null;
  verifyQrUrl: string | null;
  signers: CompletionSignerRow[];
  /** Participants with the signer role only; approvers are counted apart. */
  totalSigners: number;
  signedCount: number;
  totalApprovers: number;
  approvedCount: number;
  otpVerifiedCount: number;
}

export interface CompletionHandoffMessage {
  subject: string | null;
  body: string;
}

export const COMPLETION_PRINT_MAX_SIGNER_ROWS = 12;
export const COMPLETION_NOTE_MAX_LENGTH = 1200;
const TITLE_MAX_LENGTH = 300;
const NAME_MAX_LENGTH = 120;
const ROLE_MAX_LENGTH = 80;
const ORG_MAX_LENGTH = 160;
const PRINT_NAME_MAX_LENGTH = 60;
const PRINT_ROLE_MAX_LENGTH = 40;

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}]/gu;
const SHA256_RE = /^[0-9a-f]{64}$/;
const CERTIFICATE_CODE_RE = /^[A-Z0-9][A-Z0-9-]{3,63}$/;
const SAFE_QR_PATH_RE = /^[MmHhVvLlZz0-9.,\s-]*$/;
const SAFE_VIEWBOX_RE = /^0 0 \d{1,4} \d{1,4}$/;
const VN_TIME_ZONE = 'Asia/Ho_Chi_Minh';

/** Escapes HTML special characters for safe interpolation inside the standalone print document. */
export function escapeCompletionHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Removes control and format characters, collapses whitespace, and caps the length of one line of text. */
export function cleanCompletionLine(value: string | null | undefined, maxLength = TITLE_MAX_LENGTH): string {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

/** Cleans a multi-line note (AI or human) while keeping line breaks; strips other control characters and caps length. */
export function cleanCompletionNote(value: string | null | undefined, maxLength = COMPLETION_NOTE_MAX_LENGTH): string {
  if (typeof value !== 'string') return '';
  const lines = value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(CONTROL_CHARS_RE, ' ').replace(/[ \t]+/g, ' ').trim());
  const joined = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return joined.length <= maxLength ? joined : joined.slice(0, maxLength).trimEnd();
}

/**
 * What to do with a fresh Vy handoff note (#8381): apply it straight away when the box still holds the rule-based text
 * or an earlier Vy draft, but ask first when the person has typed their own note, so Vy never silently overwrites it.
 */
export function resolveVyNoteDraft(input: {
  currentDraft: string | null;
  editedByPerson: boolean;
  vyText: string;
}): 'apply' | 'confirm' | 'skip' {
  const vyText = cleanCompletionNote(input.vyText);
  if (!vyText) return 'skip';
  if (!input.editedByPerson || input.currentDraft === null) return 'apply';
  const current = cleanCompletionNote(input.currentDraft);
  if (!current || current === vyText) return 'apply';
  return 'confirm';
}

export interface CompletionKitDraftState {
  audience: CompletionHandoffAudience;
  noteDraft: string | null;
  noteFromVy: boolean;
  /** True once the person typed in the note box; Vy then asks before replacing it. */
  noteEditedByPerson: boolean;
}

const COMPLETION_KIT_DRAFTS_MAX = 20;
const completionKitDrafts = new Map<string, CompletionKitDraftState>();
let completionKitDraftScope: string | null = null;

/**
 * The sidebar section unmounts the kit when collapsed, so the person's choices and note are kept per envelope for the
 * session. The store is scoped to the org and member (`<slug>:<userId>`): a different scope, a sign-out or an org switch
 * clears it, so an edited note never shows up for another member or org on a shared browser (#8381). While the member is
 * still loading (no scope yet) the store is left alone: nothing is read, written or cleared.
 */
function syncCompletionKitScope(scope: string) {
  if (scope !== completionKitDraftScope) {
    completionKitDrafts.clear();
    completionKitDraftScope = scope;
  }
}

export function getCompletionKitDraft(
  scope: string | null | undefined,
  envelopeId: string,
): CompletionKitDraftState | undefined {
  if (!scope) return undefined;
  syncCompletionKitScope(scope);
  return completionKitDrafts.get(envelopeId);
}

export function rememberCompletionKitDraft(
  scope: string | null | undefined,
  envelopeId: string,
  state: CompletionKitDraftState,
): void {
  if (!scope) return;
  syncCompletionKitScope(scope);
  completionKitDrafts.delete(envelopeId);
  completionKitDrafts.set(envelopeId, state);
  while (completionKitDrafts.size > COMPLETION_KIT_DRAFTS_MAX) {
    const oldest = completionKitDrafts.keys().next().value;
    if (oldest === undefined) break;
    completionKitDrafts.delete(oldest);
  }
}

/** Drops every remembered kit draft (sign-out, org switch). */
export function clearCompletionKitDrafts(): void {
  completionKitDrafts.clear();
  completionKitDraftScope = null;
}

/** Test seam: how many drafts the store holds. */
export function completionKitDraftCount(): number {
  return completionKitDrafts.size;
}

/** Returns the lowercase SHA-256 hex digest, or null when the value is missing or malformed. */
export function normalizeCompletionSha256(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const lowered = value.trim().toLowerCase();
  return SHA256_RE.test(lowered) ? lowered : null;
}

/** Returns the uppercase certificate code (for example CS-ABCD-1234-EF56), or null when missing or malformed. */
export function normalizeCompletionCertificateCode(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const upper = value.trim().toUpperCase();
  return CERTIFICATE_CODE_RE.test(upper) ? upper : null;
}

/** Builds the public verify link only from a well-formed certificate code; null otherwise. */
export function buildCompletionVerifyUrl(certificateCode: string | null | undefined, origin?: string): string | null {
  const code = normalizeCompletionCertificateCode(certificateCode);
  if (!code) return null;
  return origin === undefined ? buildPublicVerifyUrl(code) : buildPublicVerifyUrl(code, origin);
}

/** The same guard as the Slice 48 handover section: completed, sealed, not HR or meeting minutes, with a sealed file. */
export function isCompletionHandoffEligible(envelope: CompletionEnvelopeLike | null | undefined): boolean {
  if (!envelope) return false;
  return (
    envelope.status === 'completed' &&
    envelope.sealStatus === 'sealed' &&
    envelope.sourceKind !== 'hr_contract' &&
    envelope.sourceKind !== 'meeting_minutes' &&
    Boolean(envelope.sealedFileId)
  );
}

function pad2(value: string | undefined): string {
  return (value ?? '').padStart(2, '0');
}

/** Formats an ISO timestamp in Vietnam time: `dd/MM/yyyy HH:mm` (vi) or `yyyy-MM-dd HH:mm` (en), with a GMT+7 tag. */
export function formatCompletionTimestamp(iso: string | null | undefined, locale: CompletionLocale): string | null {
  if (typeof iso !== 'string' || !iso.trim()) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: VN_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value;
  const day = pad2(get('day'));
  const month = pad2(get('month'));
  const year = get('year') ?? '';
  const hour = pad2(get('hour'));
  const minute = pad2(get('minute'));
  return locale === 'en'
    ? `${year}-${month}-${day} ${hour}:${minute} (GMT+7)`
    : `${day}/${month}/${year} ${hour}:${minute} (GMT+7)`;
}

/** Signer completion rows (CC recipients left out), ordered by routing order then name. */
export function buildCompletionSignerRows(
  signers: readonly CompletionSignerLike[],
  locale: CompletionLocale,
): CompletionSignerRow[] {
  return signers
    .filter((s) => s.signerRole !== 'cc')
    .toSorted((a, b) => a.routingOrder - b.routingOrder || a.name.localeCompare(b.name))
    .map((s) => ({
      id: s.id,
      name: cleanCompletionLine(s.name, NAME_MAX_LENGTH),
      roleLabel: cleanCompletionLine(s.roleLabel, ROLE_MAX_LENGTH),
      action: s.signerRole === 'approver' ? ('approve' as const) : ('sign' as const),
      signed: s.status === 'signed' || Boolean(s.signedAt),
      signedAtLabel: formatCompletionTimestamp(s.signedAt, locale),
      otpVerified: Boolean(s.otpVerifiedAt),
    }));
}

/** Gathers everything the card, the print document, and the messages show, with missing values kept as null. */
export function buildCompletionCertificateData(input: {
  envelope: CompletionEnvelopeLike;
  signers: readonly CompletionSignerLike[];
  locale: CompletionLocale;
  origin?: string | undefined;
}): CompletionCertificateData {
  const rows = buildCompletionSignerRows(input.signers, input.locale);
  const resolvedOrigin =
    input.origin !== undefined
      ? input.origin
      : typeof window !== 'undefined'
        ? (window.location?.origin ?? '')
        : '';
  const sealedSha256 = normalizeCompletionSha256(input.envelope.sealedSha256);
  return {
    envelopeId: cleanCompletionLine(input.envelope.id, 64),
    title: cleanCompletionLine(input.envelope.title, TITLE_MAX_LENGTH),
    completedAtLabel: formatCompletionTimestamp(input.envelope.completedAt, input.locale),
    sealedSha256,
    certificateSha256: normalizeCompletionSha256(input.envelope.certificateSha256),
    certificateCode: normalizeCompletionCertificateCode(input.envelope.certificateCode),
    verifyUrl: buildCompletionVerifyUrl(input.envelope.certificateCode, input.origin),
    verifyQrUrl: buildVerifyQrUrl(resolvedOrigin, sealedSha256),
    signers: rows,
    totalSigners: rows.filter((r) => r.action === 'sign').length,
    signedCount: rows.filter((r) => r.action === 'sign' && r.signed).length,
    totalApprovers: rows.filter((r) => r.action === 'approve').length,
    approvedCount: rows.filter((r) => r.action === 'approve' && r.signed).length,
    otpVerifiedCount: rows.filter((r) => r.otpVerified).length,
  };
}

interface MessageCopy {
  notAvailable: string;
  untitled: string;
  otpVerified: string;
  otpNotUsed: string;
  signedAt: (time: string) => string;
  approvedAt: (time: string) => string;
  notSignedYet: string;
  notApprovedYet: string;
  certificateCode: string;
  verifyLink: string;
  sealedHash: string;
  completedAt: string;
  signersHeading: string;
  participantsHeading: string;
  emailSubject: (title: string, code: string | null) => string;
  accountantGreeting: string;
  counterpartyGreeting: string;
  accountantIntro: (title: string, time: string | null) => string;
  counterpartyIntro: (title: string, time: string | null) => string;
  accountantAsk: string;
  counterpartyAsk: string;
  counterpartyAskNoLink: (hasHash: boolean) => string;
  attachNote: string;
  closing: (org: string | null) => string;
  zaloAccountant: (title: string) => string;
  zaloCounterparty: (title: string) => string;
  zaloAccountantAsk: string;
  zaloCounterpartyAsk: string;
  zaloCounterpartyAskNoLink: string;
  nextStep: (hasLink: boolean) => string;
}

const MESSAGE_COPY: Record<CompletionLocale, MessageCopy> = {
  vi: {
    notAvailable: 'chưa có',
    untitled: 'Hợp đồng chưa đặt tên',
    otpVerified: 'đã xác minh OTP',
    otpNotUsed: 'không dùng OTP',
    signedAt: (time) => `ký lúc ${time}`,
    approvedAt: (time) => `duyệt lúc ${time}`,
    notSignedYet: 'chưa có thời điểm ký',
    notApprovedYet: 'chưa có thời điểm duyệt',
    certificateCode: 'Mã chứng nhận',
    verifyLink: 'Link tra cứu xác thực',
    sealedHash: 'Mã băm SHA-256 bản đã niêm phong',
    completedAt: 'Hoàn tất lúc',
    signersHeading: 'Các bên đã ký:',
    participantsHeading: 'Các bên đã ký và duyệt:',
    emailSubject: (title, code) => (code ? `Hợp đồng đã ký xong: ${title} (mã ${code})` : `Hợp đồng đã ký xong: ${title}`),
    accountantGreeting: 'Chào anh/chị kế toán,',
    counterpartyGreeting: 'Kính gửi anh/chị,',
    accountantIntro: (title, time) =>
      time
        ? `Hợp đồng "${title}" đã được các bên ký đủ lúc ${time} và bản PDF đã được niêm phong.`
        : `Hợp đồng "${title}" đã được các bên ký đủ và niêm phong.`,
    counterpartyIntro: (title, time) =>
      time
        ? `Cảm ơn anh/chị đã ký. Hợp đồng "${title}" đã hoàn tất ký lúc ${time} và bản PDF đã được niêm phong.`
        : `Cảm ơn anh/chị đã ký. Hợp đồng "${title}" đã hoàn tất và được niêm phong.`,
    accountantAsk: 'Nhờ anh/chị lưu hồ sơ và đối chiếu với chứng từ kế toán liên quan.',
    counterpartyAsk: 'Anh/chị có thể mở link trên để tự kiểm tra bản PDF đã niêm phong còn nguyên vẹn.',
    counterpartyAskNoLink: (hasHash) =>
      hasHash
        ? 'Anh/chị có thể đối chiếu mã băm SHA-256 ở trên với bản PDF đã niêm phong gửi kèm.'
        : 'Nhờ anh/chị lưu bản PDF đã niêm phong gửi kèm.',
    attachNote: 'Bản PDF đã niêm phong được gửi kèm.',
    closing: (org) => (org ? `Trân trọng,\n${org}` : 'Trân trọng.'),
    zaloAccountant: (title) => `Chào anh/chị, hợp đồng "${title}" đã ký đủ và niêm phong.`,
    zaloCounterparty: (title) => `Cảm ơn anh/chị đã ký hợp đồng "${title}". Hợp đồng đã hoàn tất và niêm phong.`,
    zaloAccountantAsk: 'Nhờ anh/chị lưu hồ sơ giúp em. File PDF em gửi ngay sau tin này.',
    zaloCounterpartyAsk: 'Anh/chị bấm link để kiểm tra bản đã niêm phong. File PDF em gửi ngay sau tin này.',
    zaloCounterpartyAskNoLink: 'File PDF đã niêm phong em gửi ngay sau tin này.',
    nextStep: (hasLink) =>
      hasLink
        ? 'Việc tiếp theo: gửi bản PDF đã niêm phong và link xác thực cho kế toán và đối tác.'
        : 'Việc tiếp theo: gửi bản PDF đã niêm phong cho kế toán và đối tác.',
  },
  en: {
    notAvailable: 'not available',
    untitled: 'Untitled contract',
    otpVerified: 'OTP verified',
    otpNotUsed: 'no OTP',
    signedAt: (time) => `signed ${time}`,
    approvedAt: (time) => `approved ${time}`,
    notSignedYet: 'no signing time recorded',
    notApprovedYet: 'no approval time recorded',
    certificateCode: 'Certificate code',
    verifyLink: 'Verification link',
    sealedHash: 'Sealed PDF SHA-256',
    completedAt: 'Completed at',
    signersHeading: 'Signed by:',
    participantsHeading: 'Signed and approved by:',
    emailSubject: (title, code) => (code ? `Contract fully signed: ${title} (code ${code})` : `Contract fully signed: ${title}`),
    accountantGreeting: 'Hello,',
    counterpartyGreeting: 'Dear partner,',
    accountantIntro: (title, time) =>
      time
        ? `The contract "${title}" was signed by all parties at ${time}, and the PDF is sealed.`
        : `The contract "${title}" has been signed by all parties and sealed.`,
    counterpartyIntro: (title, time) =>
      time
        ? `Thank you for signing. The contract "${title}" was fully signed at ${time}, and the PDF is sealed.`
        : `Thank you for signing. The contract "${title}" is complete and sealed.`,
    accountantAsk: 'Please file it and match it against the related accounting records.',
    counterpartyAsk: 'You can open the link above to check that the sealed PDF is intact.',
    counterpartyAskNoLink: (hasHash) =>
      hasHash
        ? 'You can compare the SHA-256 hash above with the attached sealed PDF.'
        : 'Please keep the attached sealed PDF for your records.',
    attachNote: 'The sealed PDF is attached.',
    closing: (org) => (org ? `Best regards,\n${org}` : 'Best regards.'),
    zaloAccountant: (title) => `Hello, the contract "${title}" is fully signed and sealed.`,
    zaloCounterparty: (title) => `Thank you for signing "${title}". The contract is complete and sealed.`,
    zaloAccountantAsk: 'Please file it. I will send the PDF right after this message.',
    zaloCounterpartyAsk: 'Tap the link to check the sealed copy. I will send the PDF right after this message.',
    zaloCounterpartyAskNoLink: 'I will send the sealed PDF right after this message.',
    nextStep: (hasLink) =>
      hasLink
        ? 'Next: send the sealed PDF and the verification link to the accountant and the counterparty.'
        : 'Next: send the sealed PDF to the accountant and the counterparty.',
  },
};

function signerLine(row: CompletionSignerRow, copy: MessageCopy): string {
  const role = row.roleLabel ? ` (${row.roleLabel})` : '';
  const approve = row.action === 'approve';
  const when = row.signedAtLabel
    ? (approve ? copy.approvedAt : copy.signedAt)(row.signedAtLabel)
    : approve
      ? copy.notApprovedYet
      : copy.notSignedYet;
  const otp = row.otpVerified ? copy.otpVerified : copy.otpNotUsed;
  return `- ${row.name || copy.notAvailable}${role}: ${when}, ${otp}`;
}

/** Builds the Zalo (short, no subject) or email (subject and full details) handoff message; copy only, a person sends. */
export function buildCompletionHandoffMessage(input: {
  data: CompletionCertificateData;
  channel: CompletionHandoffChannel;
  audience: CompletionHandoffAudience;
  locale: CompletionLocale;
  orgName?: string | null | undefined;
}): CompletionHandoffMessage {
  const copy = MESSAGE_COPY[input.locale === 'en' ? 'en' : 'vi'];
  const { data } = input;
  const title = data.title || copy.untitled;
  const org = cleanCompletionLine(input.orgName, ORG_MAX_LENGTH) || null;
  const codeLine = `${copy.certificateCode}: ${data.certificateCode ?? copy.notAvailable}`;
  const linkLine = data.verifyUrl ? `${copy.verifyLink}: ${data.verifyUrl}` : null;

  if (input.channel === 'zalo') {
    const lines = [
      input.audience === 'accountant' ? copy.zaloAccountant(title) : copy.zaloCounterparty(title),
      codeLine,
      ...(linkLine ? [linkLine] : []),
      input.audience === 'accountant'
        ? copy.zaloAccountantAsk
        : linkLine
          ? copy.zaloCounterpartyAsk
          : copy.zaloCounterpartyAskNoLink,
    ];
    return { subject: null, body: lines.join('\n') };
  }

  const lines = [
    input.audience === 'accountant' ? copy.accountantGreeting : copy.counterpartyGreeting,
    '',
    input.audience === 'accountant'
      ? copy.accountantIntro(title, data.completedAtLabel)
      : copy.counterpartyIntro(title, data.completedAtLabel),
    '',
    codeLine,
    ...(linkLine ? [linkLine] : []),
    `${copy.sealedHash}: ${data.sealedSha256 ?? copy.notAvailable}`,
    '',
    ...(data.signers.length > 0
      ? [
          data.totalApprovers > 0 ? copy.participantsHeading : copy.signersHeading,
          ...data.signers.map((r) => signerLine(r, copy)),
          '',
        ]
      : []),
    input.audience === 'accountant'
      ? copy.accountantAsk
      : linkLine
        ? copy.counterpartyAsk
        : copy.counterpartyAskNoLink(Boolean(data.sealedSha256)),
    copy.attachNote,
    '',
    copy.closing(org),
  ];
  return { subject: copy.emailSubject(title, data.certificateCode), body: lines.join('\n') };
}

/** Email text for the clipboard: the subject line first, then the body. */
export function formatCompletionEmailForClipboard(message: CompletionHandoffMessage, locale: CompletionLocale): string {
  if (!message.subject) return message.body;
  const label = locale === 'en' ? 'Subject' : 'Tiêu đề';
  return `${label}: ${message.subject}\n\n${message.body}`;
}

/** A short deterministic handoff note shown with AI off and used as the starting point for Vy's draft. */
export function buildDeterministicHandoffNote(data: CompletionCertificateData, locale: CompletionLocale): string {
  const copy = MESSAGE_COPY[locale === 'en' ? 'en' : 'vi'];
  const title = data.title || copy.untitled;
  if (locale === 'en') {
    return [
      `"${title}" is complete: ${data.signedCount}/${data.totalSigners} signer(s) signed${
        data.totalApprovers > 0 ? `, ${data.approvedCount}/${data.totalApprovers} approver(s) approved` : ''
      }, ${data.otpVerifiedCount} with OTP.`,
      `${copy.completedAt}: ${data.completedAtLabel ?? copy.notAvailable}. ${copy.certificateCode}: ${data.certificateCode ?? copy.notAvailable}.`,
      copy.nextStep(Boolean(data.verifyUrl)),
    ].join('\n');
  }
  return [
    `"${title}" đã hoàn tất: ${data.signedCount}/${data.totalSigners} người ký${
      data.totalApprovers > 0 ? `, ${data.approvedCount}/${data.totalApprovers} người duyệt` : ''
    }, ${data.otpVerifiedCount} người xác minh OTP.`,
    `${copy.completedAt}: ${data.completedAtLabel ?? copy.notAvailable}. ${copy.certificateCode}: ${data.certificateCode ?? copy.notAvailable}.`,
    copy.nextStep(Boolean(data.verifyUrl)),
  ].join('\n');
}

export interface CompletionQrSvg {
  viewBox: string;
  d: string;
}

/** Inline QR SVG markup for the print document, validating viewBox and path data strictly. */
export function buildCompletionQrSvgMarkup(qr: CompletionQrSvg | null | undefined, sizePx = 132): string {
  if (!qr) return '';
  const viewBox = qr.viewBox.trim();
  if (!SAFE_VIEWBOX_RE.test(viewBox) || !SAFE_QR_PATH_RE.test(qr.d) || !qr.d) return '';
  const size = Math.max(64, Math.min(512, Math.round(sizePx)));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${size}" height="${size}" shape-rendering="crispEdges" role="img" aria-label="QR"><rect width="100%" height="100%" fill="Canvas"/><path d="${qr.d}" fill="currentColor"/></svg>`;
}

interface PrintCopy {
  docTitle: string;
  heading: string;
  subheading: string;
  envelopeId: string;
  title: string;
  completedAt: string;
  certificateCode: string;
  sealedHash: string;
  certificateHash: string;
  verifyLink: string;
  verifyQrLink: string;
  scanHint: string;
  signersHeading: string;
  colName: string;
  colRole: string;
  colSignedAt: string;
  participantsHeading: string;
  colOtp: string;
  otpYes: string;
  otpNo: string;
  moreSigners: (count: number) => string;
  notAvailable: string;
  summary: (signed: number, total: number, otp: number) => string;
  approverSummary: (approved: number, total: number) => string;
  approvedCell: (time: string) => string;
  printHint: string;
  footer: string;
  legalFraming: string;
  issuedBy: (org: string) => string;
}

const PRINT_COPY: Record<CompletionLocale, PrintCopy> = {
  vi: {
    docTitle: 'Chứng nhận xác thực và bàn giao hợp đồng',
    heading: 'Chứng nhận xác thực và bàn giao hợp đồng',
    subheading: 'Tóm tắt dữ liệu xác thực của hợp đồng đã ký đủ và niêm phong.',
    envelopeId: 'Mã hồ sơ',
    title: 'Tên hợp đồng',
    completedAt: 'Hoàn tất lúc',
    certificateCode: 'Mã chứng nhận',
    sealedHash: 'SHA-256 bản PDF đã niêm phong',
    certificateHash: 'SHA-256 chứng thư hoàn tất',
    verifyLink: 'Link tra cứu xác thực',
    verifyQrLink: 'Link QR đối chiếu SHA-256',
    scanHint: 'Quét mã QR để tự điền mã SHA-256 và đối chiếu bản PDF ngoại tuyến.',
    signersHeading: 'Các bên ký',
    participantsHeading: 'Các bên ký và duyệt',
    colName: 'Họ tên',
    colRole: 'Vai trò',
    colSignedAt: 'Thời điểm hoàn tất',
    colOtp: 'OTP',
    otpYes: 'Đã xác minh',
    otpNo: 'Không dùng',
    moreSigners: (count) => `Và ${count} người ký khác (xem chi tiết trong hồ sơ).`,
    notAvailable: 'Chưa có',
    summary: (signed, total, otp) => `${signed}/${total} người đã ký, ${otp} người xác minh OTP.`,
    approverSummary: (approved, total) => `${approved}/${total} người đã duyệt.`,
    approvedCell: (time) => `Duyệt lúc ${time}`,
    printHint: 'Bấm Ctrl+P (hoặc Chia sẻ, In trên điện thoại) để in hoặc lưu PDF.',
    footer:
      'Trang này chỉ tóm tắt dữ liệu xác thực. Bản có giá trị là file PDF đã niêm phong; đối chiếu mã băm SHA-256 hoặc quét mã QR để kiểm tra.',
    legalFraming:
      'Khung pháp lý: Phiếu đối chiếu SHA-256 này hỗ trợ xác nhận điện tử theo Khoản 4 Điều 22 Luật Giao dịch điện tử 20/2023/QH15, không phải chứng thư số từ tổ chức CA/CeCA được cấp phép.',
    issuedBy: (org) => `Đơn vị phát hành: ${org}`,
  },
  en: {
    docTitle: 'Contract verification and handoff certificate',
    heading: 'Contract verification and handoff certificate',
    subheading: 'Verification summary of a fully signed and sealed contract.',
    envelopeId: 'Envelope ID',
    title: 'Contract title',
    completedAt: 'Completed at',
    certificateCode: 'Certificate code',
    sealedHash: 'Sealed PDF SHA-256',
    certificateHash: 'Completion certificate SHA-256',
    verifyLink: 'Verification link',
    verifyQrLink: 'QR SHA-256 verification link',
    scanHint: 'Scan the QR code to pre-fill the SHA-256 hash and check the PDF offline.',
    signersHeading: 'Signers',
    participantsHeading: 'Signers and approvers',
    colName: 'Name',
    colRole: 'Role',
    colSignedAt: 'Completed at',
    colOtp: 'OTP',
    otpYes: 'Verified',
    otpNo: 'Not used',
    moreSigners: (count) => `And ${count} more signer(s) (see the envelope for details).`,
    notAvailable: 'Not available',
    summary: (signed, total, otp) => `${signed}/${total} signed, ${otp} verified by OTP.`,
    approverSummary: (approved, total) => `${approved}/${total} approved.`,
    approvedCell: (time) => `Approved ${time}`,
    printHint: 'Press Ctrl+P (or Share, Print on a phone) to print or save as PDF.',
    footer:
      'This page only summarizes verification data. The sealed PDF is the document of record; compare the SHA-256 hash or scan the QR code to check it.',
    legalFraming:
      'Legal framing: This SHA-256 verification slip supports electronic confirmation under Art. 22.4 of Vietnam Law on Electronic Transactions 20/2023/QH15 and is not a certificate from a licensed CA/CeCA.',
    issuedBy: (org) => `Issued by: ${org}`,
  },
};

/** Long unbroken runs (a pasted name with no spaces) get a soft break so a fixed-width print column never overflows. */
function escapeWithSoftBreaks(value: string): string {
  return escapeCompletionHtml(value.replace(/(\S{24})(?=\S)/gu, '$1\u0000')).replaceAll('\u0000', '<wbr>');
}

/**
 * Same-origin stylesheet links for the print tab. The tab is a blob: document, which inherits the app's CSP
 * (`style-src 'self'`), so the inline <style> below only applies to the downloaded file; in the tab, the app's own
 * stylesheet (same origin, allowed by that CSP) styles the utility classes on each element. Only http(s) URLs on the
 * given origin are kept.
 */
export function sameOriginStylesheetHrefs(hrefs: readonly string[], origin: string | null | undefined): string[] {
  if (!origin) return [];
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const href of hrefs) {
    try {
      const url = new URL(href, base);
      if ((url.protocol === 'https:' || url.protocol === 'http:') && url.origin === base.origin && !out.includes(url.href)) {
        out.push(url.href);
      }
    } catch {
      // Skip malformed hrefs.
    }
    if (out.length >= 8) break;
  }
  return out;
}

/**
 * A 1-page A4 print document: no script, every user-controlled value escaped, missing hashes or certificate code shown
 * as "not available". Styling works in both places it opens: the inline <style> for the downloaded file, and the app's
 * same-origin stylesheet (utility classes) for the blob: tab, whose inherited CSP blocks inline styles.
 */
export function buildCompletionCertificatePrintHtml(input: {
  data: CompletionCertificateData;
  locale: CompletionLocale;
  qr?: CompletionQrSvg | null | undefined;
  orgName?: string | null | undefined;
  /** Same-origin stylesheet URLs, already filtered with sameOriginStylesheetHrefs. */
  stylesheetHrefs?: readonly string[] | undefined;
}): string {
  const locale: CompletionLocale = input.locale === 'en' ? 'en' : 'vi';
  const copy = PRINT_COPY[locale];
  const { data } = input;
  const esc = escapeCompletionHtml;
  const na = `<span class="na italic text-muted-foreground">${esc(copy.notAvailable)}</span>`;
  const value = (v: string | null, mono = false) =>
    v
      ? mono
        ? `<span class="mono font-mono break-all">${esc(v)}</span>`
        : `<span class="break-words">${escapeWithSoftBreaks(v)}</span>`
      : na;
  const org = cleanCompletionLine(input.orgName, ORG_MAX_LENGTH);
  const qrTargetUrl = data.verifyQrUrl ?? data.verifyUrl;
  const resolvedQr =
    input.qr !== undefined
      ? input.qr
      : qrTargetUrl
        ? (() => {
            const generated = safeQrSvgPath(qrTargetUrl, 4);
            return generated.ok ? { viewBox: generated.viewBox, d: generated.d } : null;
          })()
        : null;
  const qrMarkup = qrTargetUrl ? buildCompletionQrSvgMarkup(resolvedQr) : '';
  const shown = data.signers.slice(0, COMPLETION_PRINT_MAX_SIGNER_ROWS);
  const hidden = data.signers.length - shown.length;
  const links = (input.stylesheetHrefs ?? [])
    .filter((href) => /^https?:\/\//u.test(href))
    .slice(0, 8)
    .map((href) => `<link rel="stylesheet" href="${esc(href)}">`)
    .join('\n');
  const cell = 'border border-border px-1.5 py-1 text-left align-top';
  const factTh = 'w-1/3 py-1 pr-2 text-left align-top font-semibold text-muted-foreground';

  const signerRows = shown
    .map((r) => {
      const name = cleanCompletionLine(r.name, PRINT_NAME_MAX_LENGTH) || null;
      const role = cleanCompletionLine(r.roleLabel, PRINT_ROLE_MAX_LENGTH) || null;
      const when = r.signedAtLabel ? (r.action === 'approve' ? copy.approvedCell(r.signedAtLabel) : r.signedAtLabel) : null;
      return `<tr><td class="${cell}">${value(name)}</td><td class="${cell}">${value(role)}</td><td class="${cell}">${value(when)}</td><td class="${cell}">${esc(r.otpVerified ? copy.otpYes : copy.otpNo)}</td></tr>`;
    })
    .join('');
  const summary =
    copy.summary(data.signedCount, data.totalSigners, data.otpVerifiedCount) +
    (data.totalApprovers > 0 ? ` ${copy.approverSummary(data.approvedCount, data.totalApprovers)}` : '');

  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src data:">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light">
<title>${esc(copy.docTitle)}${data.title ? `: ${esc(data.title)}` : ''}</title>
${links}
<style>
@page { size: A4 portrait; margin: 12mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: CanvasText; background: Canvas; margin: 0; padding: 14px; font-size: 12px; line-height: 1.45; }
h1 { font-size: 17px; margin: 0 0 2px; }
.sub { opacity: 0.75; margin: 0 0 12px; }
.top { display: flex; gap: 16px; align-items: flex-start; }
.facts { flex: 1; border-collapse: collapse; width: 100%; table-layout: fixed; }
.facts th { text-align: left; width: 34%; opacity: 0.8; font-weight: 600; padding: 4px 8px 4px 0; vertical-align: top; }
.facts td { padding: 4px 0; overflow-wrap: anywhere; }
.qr { width: 156px; flex-shrink: 0; text-align: center; font-size: 11px; opacity: 0.95; padding: 6px; border: 1px solid color-mix(in srgb, currentColor 20%, transparent); border-radius: 6px; background: Canvas; }
.qr svg { color: CanvasText; display: block; margin: 0 auto 4px; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; word-break: break-all; }
.na { opacity: 0.6; font-style: italic; }
h2 { font-size: 14px; margin: 16px 0 4px; }
.summary { margin: 0 0 6px; }
table.signers { width: 100%; border-collapse: collapse; table-layout: fixed; }
table.signers th, table.signers td { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); padding: 4px 6px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
table.signers th { background: color-mix(in srgb, currentColor 6%, transparent); }
.more { opacity: 0.8; margin-top: 4px; }
.footer { margin-top: 14px; padding-top: 8px; border-top: 1px solid color-mix(in srgb, currentColor 20%, transparent); opacity: 0.85; font-size: 11px; }
.legal { margin: 6px 0 0; }
.hint { border: 1px dashed color-mix(in srgb, currentColor 35%, transparent); padding: 6px 8px; margin-bottom: 10px; font-size: 12px; }
@media print { body { padding: 0; } .hint { display: none; } }
</style>
</head>
<body class="bg-background p-4 text-xs leading-snug text-foreground print:p-0">
<div class="hint mb-3 rounded-md border border-dashed border-border p-2 print:hidden">${esc(copy.printHint)}</div>
<h1 class="text-base font-semibold">${esc(copy.heading)}</h1>
<p class="sub mb-3 text-muted-foreground">${esc(copy.subheading)}</p>
<div class="top flex items-start gap-4">
<table class="facts w-full table-fixed border-collapse">
<tbody>
<tr><th class="${factTh}">${esc(copy.title)}</th><td class="py-1">${value(data.title || null)}</td></tr>
<tr><th class="${factTh}">${esc(copy.envelopeId)}</th><td class="py-1">${value(data.envelopeId || null, true)}</td></tr>
<tr><th class="${factTh}">${esc(copy.completedAt)}</th><td class="py-1">${value(data.completedAtLabel)}</td></tr>
<tr><th class="${factTh}">${esc(copy.certificateCode)}</th><td class="py-1">${value(data.certificateCode, true)}</td></tr>
<tr><th class="${factTh}">${esc(copy.sealedHash)}</th><td class="py-1">${value(data.sealedSha256, true)}</td></tr>
<tr><th class="${factTh}">${esc(copy.certificateHash)}</th><td class="py-1">${value(data.certificateSha256, true)}</td></tr>
<tr><th class="${factTh}">${esc(copy.verifyLink)}</th><td class="py-1">${value(data.verifyUrl, true)}</td></tr>
${data.verifyQrUrl ? `<tr><th class="${factTh}">${esc(copy.verifyQrLink)}</th><td class="py-1">${value(data.verifyQrUrl, true)}</td></tr>` : ''}
</tbody>
</table>
${qrMarkup ? `<div class="qr w-36 shrink-0 text-center">${qrMarkup}<div>${esc(copy.scanHint)}</div></div>` : ''}
</div>
<h2 class="mt-4 mb-1 text-sm font-semibold">${esc(data.totalApprovers > 0 ? copy.participantsHeading : copy.signersHeading)}</h2>
<p class="summary mb-1.5">${esc(summary)}</p>
<table class="signers w-full table-fixed border-collapse">
<thead><tr class="bg-muted"><th class="${cell} w-1/3">${esc(copy.colName)}</th><th class="${cell}">${esc(copy.colRole)}</th><th class="${cell}">${esc(copy.colSignedAt)}</th><th class="${cell} w-1/6">${esc(copy.colOtp)}</th></tr></thead>
<tbody>${signerRows}</tbody>
</table>
${hidden > 0 ? `<p class="more mt-1 text-muted-foreground">${esc(copy.moreSigners(hidden))}</p>` : ''}
<div class="footer mt-4 border-t border-border pt-2 text-muted-foreground">${org ? `${esc(copy.issuedBy(org))}<br>` : ''}${esc(copy.footer)}<p class="legal mt-1.5">${esc(copy.legalFraming)}</p></div>
</body>
</html>`;
}

/** A safe file name for the download fallback, from the certificate code or the envelope id. */
export function completionCertificateFilename(data: CompletionCertificateData): string {
  const base = (data.certificateCode ?? data.envelopeId ?? '').replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return `verification-${base || 'certificate'}.html`;
}

/**
 * Opens the print document in a new tab (Blob URL, opener cleared, location.replace) and falls back to downloading
 * the HTML file when the popup is blocked. Returns true when a tab opened.
 */
export function openPrintableCompletionCertificate(html: string, fallbackFilename: string): boolean {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let win: Window | null = null;
  try {
    win = window.open('', '_blank');
    if (win) {
      try {
        win.opener = null;
      } catch {
        // Ignore if opener is read-only in a restricted browser context.
      }
      win.location.replace(url);
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 60_000);
      return true;
    }
  } catch {
    // A sandbox or extension made window.open or the navigation throw: close any half-open tab and download instead.
    try {
      win?.close();
    } catch {
      // Ignore: the tab may already be gone.
    }
  }
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fallbackFilename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
  return false;
}
