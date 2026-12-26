// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for eSign Zalo OA Engage composer handoff (#4720, #6593).
// Zero React imports, zero LLM calls, and strict exclusion of confidential hr_contract and meeting_minutes envelopes.
import { CONVERSATION_PROVIDER_RULES, hasNamePlaceholder } from '@ludy/kernel-contract';

export const SIGN_ZALO_PROVIDER = 'zalo_oa';
export const SIGN_ZALO_DRAFT_MAX: number = CONVERSATION_PROVIDER_RULES.zalo_oa?.replyMax ?? 2000;
export const SIGN_ZALO_THREADS_MAX = 15;

export type SignZaloHandoffMode = 'invite' | 'remind' | 'completed';

export function isConfidentialSignSourceKind(sourceKind: string): boolean {
  return sourceKind === 'hr_contract' || sourceKind === 'meeting_minutes';
}

export function getEligibleSignZaloSigners<T extends { signerRole: string; status: string }>(
  signers: readonly T[],
): T[] {
  return signers.filter((s) => s.signerRole !== 'cc' && (s.status === 'pending' || s.status === 'viewed'));
}

export function canOfferSignZaloHandoff(input: {
  sourceKind: string;
  status: string;
  sealStatus?: string | null | undefined;
  expiresAt?: string | null | undefined;
  signers: readonly { signerRole: string; status: string }[];
  canManageLinks?: boolean | undefined;
  socialInstalled?: boolean | undefined;
  zaloRemindEnabled?: boolean | undefined;
  now?: number | undefined;
}): boolean {
  if (input.socialInstalled === false) return false;
  if (input.canManageLinks === false) return false;
  if (isConfidentialSignSourceKind(input.sourceKind)) return false;
  if (input.status === 'completed') {
    return input.sealStatus === 'sealed' && input.zaloRemindEnabled !== false;
  }
  if (input.status !== 'sent' && input.status !== 'in_progress') return false;
  if (input.expiresAt) {
    const expiresMs = Date.parse(input.expiresAt);
    if (Number.isFinite(expiresMs) && expiresMs <= (input.now ?? Date.now())) {
      return false;
    }
  }
  return getEligibleSignZaloSigners(input.signers).length > 0;
}

export interface SignZaloThreadSourceItem {
  id: string;
  kind: string;
  status?: string;
  channel: { provider: string; displayName: string };
  lastMessageAt: string | null;
  replyWindowUntil?: string | null;
  contact?: {
    partyName?: string | null;
    displayName?: string | null;
    idTail?: string | null;
  };
}

export interface SignZaloThreadOption {
  id: string;
  channelName: string;
  contactName: string | null;
  lastMessageAt: string | null;
  replyWindowUntil: string | null;
  linkedToContact: boolean;
  status: string | null;
}

function contactLabelOf(item: SignZaloThreadSourceItem): string | null {
  const raw = item.contact?.partyName ?? item.contact?.displayName ?? null;
  const trimmed = raw?.trim();
  if (trimmed) return trimmed;
  const tail = item.contact?.idTail?.trim();
  return tail ? `#${tail}` : null;
}

/** Deduplicates and prioritizes Zalo OA direct threads (CRM-linked contact threads first, then newest activity). */
export function zaloDirectThreadsOf(input: {
  linkedLists?: ReadonlyArray<ReadonlyArray<SignZaloThreadSourceItem> | undefined>;
  recentDirectList?: ReadonlyArray<SignZaloThreadSourceItem> | undefined;
  limit?: number;
}): SignZaloThreadOption[] {
  const byId = new Map<string, SignZaloThreadOption>();

  const upsert = (item: SignZaloThreadSourceItem, linkedToContact: boolean) => {
    if (item.kind !== 'direct' || item.channel.provider !== SIGN_ZALO_PROVIDER) return;
    const prev = byId.get(item.id);
    const nextContact = contactLabelOf(item) ?? prev?.contactName ?? null;
    const prevDate = prev?.lastMessageAt ?? '';
    const itemDate = item.lastMessageAt ?? '';
    const latestAt = itemDate > prevDate ? item.lastMessageAt : (prev?.lastMessageAt ?? item.lastMessageAt);
    byId.set(item.id, {
      id: item.id,
      channelName: item.channel.displayName || prev?.channelName || 'Zalo OA',
      contactName: nextContact,
      lastMessageAt: latestAt,
      replyWindowUntil: item.replyWindowUntil ?? prev?.replyWindowUntil ?? null,
      linkedToContact: Boolean(prev?.linkedToContact || linkedToContact),
      status: item.status ?? prev?.status ?? null,
    });
  };

  for (const list of input.linkedLists ?? []) {
    for (const item of list ?? []) {
      upsert(item, true);
    }
  }
  for (const item of input.recentDirectList ?? []) {
    upsert(item, false);
  }

  const max = input.limit ?? SIGN_ZALO_THREADS_MAX;
  return [...byId.values()]
    .sort((a, b) => {
      if (a.linkedToContact !== b.linkedToContact) return a.linkedToContact ? -1 : 1;
      const dateCmp = (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? '');
      if (dateCmp !== 0) return dateCmp;
      return b.id.localeCompare(a.id);
    })
    .slice(0, max);
}

// Strips control/invisible characters and braces so untrusted envelope titles or signer names can never inject `{tên}` placeholders.
function sanitizeOneLine(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}{}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function sanitizeMultiline(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\r\n?/gu, '\n')
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}{}]/gu, (ch) => (ch === '\n' ? ch : ' '))
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function sanitizeSigningUrl(rawUrl: string): string {
  return rawUrl
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}{}\r\n]/gu, '')
    .trim();
}

export interface SignZaloDraftInput {
  envelopeTitle: string;
  signerName: string;
  signingUrl: string;
  requireEmailOtp?: boolean | undefined;
  expiresAtText?: string | null | undefined;
  customNote?: string | null | undefined;
  max?: number | undefined;
}

export interface SignZaloDraftResult {
  text: string;
  length: number;
  max: number;
  fits: boolean;
}

/** Builds a deterministic Vietnamese Zalo OA signing invitation draft (0 LLM calls). */
export function buildSignZaloDraft(input: SignZaloDraftInput): SignZaloDraftResult {
  const max = input.max ?? SIGN_ZALO_DRAFT_MAX;
  const cleanTitle = sanitizeOneLine(input.envelopeTitle) || 'Tài liệu ký kết';
  const cleanSigner = sanitizeOneLine(input.signerName);
  const cleanUrl = sanitizeSigningUrl(input.signingUrl);
  const cleanNote = input.customNote ? sanitizeMultiline(input.customNote) : '';
  const cleanExpiry = input.expiresAtText ? sanitizeOneLine(input.expiresAtText) : '';

  if (!cleanUrl) {
    return { text: '', length: 0, max, fits: false };
  }

  const blocks: string[] = [
    cleanSigner ? `Kính gửi ${cleanSigner},` : 'Kính chào Quý khách,',
    `Mời Anh/Chị xem và ký tài liệu "${cleanTitle}" qua liên kết bảo mật dưới đây:\n${cleanUrl}`,
  ];

  if (cleanNote) {
    blocks.push(cleanNote);
  }

  const notes: string[] = ['Vui lòng mở trực tiếp liên kết trên điện thoại hoặc máy tính để ký.'];
  if (input.requireEmailOtp) {
    notes.push('Khi mở tài liệu, vui lòng nhập mã OTP 6 chữ số được gửi tới email đã đăng ký.');
  }
  if (cleanExpiry) {
    notes.push(`Hạn ký: ${cleanExpiry}.`);
  }
  blocks.push(`Lưu ý: ${notes.join(' ')}`);

  const text = blocks.join('\n\n').trim();
  if (hasNamePlaceholder(text)) {
    return { text: '', length: 0, max, fits: false };
  }
  return {
    text,
    length: text.length,
    max,
    fits: text.length > 0 && text.length <= max,
  };
}

export interface SignZaloPreviewDraftInput extends Omit<SignZaloDraftInput, 'signingUrl'> {
  mintedUrl?: string | null | undefined;
  placeholderUrl: string;
  worstCaseUrl: string;
}

/**
 * Builds the deterministic preview draft while enforcing the worst-case minted signing URL length budget
 * so a shorter placeholder can never hide an over-limit message before token minting (#4729).
 */
export function buildSignZaloPreviewDraft(input: SignZaloPreviewDraftInput): SignZaloDraftResult {
  const { mintedUrl, placeholderUrl, worstCaseUrl, ...base } = input;
  const cleanMinted = mintedUrl?.trim() ?? '';
  if (cleanMinted) {
    return buildSignZaloDraft({ ...base, signingUrl: cleanMinted });
  }
  const preview = buildSignZaloDraft({ ...base, signingUrl: placeholderUrl });
  const budget = buildSignZaloDraft({ ...base, signingUrl: worstCaseUrl });
  return {
    text: preview.text,
    length: Math.max(preview.length, budget.length),
    max: preview.max,
    fits: preview.fits && budget.fits,
  };
}

function trimNoteToBudget(note: string, remainingChars: number): string | null {
  if (remainingChars < 20) return null;
  const cleaned = sanitizeMultiline(note);
  if (!cleaned) return null;
  if (cleaned.length <= remainingChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, remainingChars - 3)).trimEnd()}...`;
}

/**
 * Builds a Zalo invite draft while trimming an over-long envelope message to the remaining character budget
 * so a saved 5000-char envelope message never disables Zalo OA handoff.
 */
export function fitSignZaloDraft(input: SignZaloDraftInput): SignZaloDraftResult {
  const first = buildSignZaloDraft(input);
  if (first.fits || !input.customNote?.trim()) return first;

  const baseline = buildSignZaloDraft({ ...input, customNote: null });
  if (!baseline.fits) return baseline;

  // Joining an extra block adds "\n\n" (2 chars).
  const remaining = baseline.max - baseline.length - 2;
  const trimmedNote = trimNoteToBudget(input.customNote, remaining);
  if (!trimmedNote) return baseline;

  const fitted = buildSignZaloDraft({ ...input, customNote: trimmedNote });
  return fitted.fits ? fitted : baseline;
}

/** Preview counterpart to fitSignZaloDraft, enforcing the worst-case minted URL budget. */
export function fitSignZaloPreviewDraft(input: SignZaloPreviewDraftInput): SignZaloDraftResult {
  const first = buildSignZaloPreviewDraft(input);
  if (first.fits || !input.customNote?.trim()) return first;

  const baseline = buildSignZaloPreviewDraft({ ...input, customNote: null });
  if (!baseline.fits) return baseline;

  const remaining = baseline.max - baseline.length - 2;
  const trimmedNote = trimNoteToBudget(input.customNote, remaining);
  if (!trimmedNote) return baseline;

  const fitted = buildSignZaloPreviewDraft({ ...input, customNote: trimmedNote });
  return fitted.fits ? fitted : baseline;
}

export interface SignZaloRemindDraftInput extends SignZaloDraftInput {
  autoReminderCount?: number | undefined;
  reminderMaxCount?: number | undefined;
  locale?: 'vi' | 'en' | undefined;
}

/** Builds a deterministic Zalo OA signing reminder draft (0 LLM calls; accepts optional Vy customNote after explicit Apply). */
export function buildSignZaloRemindDraft(input: SignZaloRemindDraftInput): SignZaloDraftResult {
  const max = input.max ?? SIGN_ZALO_DRAFT_MAX;
  const locale = input.locale === 'en' ? 'en' : 'vi';
  const cleanTitle = sanitizeOneLine(input.envelopeTitle) || (locale === 'en' ? 'Signing document' : 'Tài liệu ký kết');
  const cleanSigner = sanitizeOneLine(input.signerName);
  const cleanUrl = sanitizeSigningUrl(input.signingUrl);
  const cleanNote = input.customNote ? sanitizeMultiline(input.customNote) : '';
  const cleanExpiry = input.expiresAtText ? sanitizeOneLine(input.expiresAtText) : '';
  const count = input.autoReminderCount ?? 0;
  const maxCount = input.reminderMaxCount ?? 0;

  if (!cleanUrl) {
    return { text: '', length: 0, max, fits: false };
  }

  const blocks: string[] =
    locale === 'en'
      ? [
          cleanSigner ? `Dear ${cleanSigner},` : 'Hello,',
          `Gentle reminder to review and sign "${cleanTitle}" using the secure link below:\n${cleanUrl}`,
        ]
      : [
          cleanSigner ? `Kính gửi ${cleanSigner},` : 'Kính chào Quý khách,',
          `Xin nhắc nhẹ Anh/Chị vui lòng xem và hoàn tất ký tài liệu "${cleanTitle}" qua liên kết bảo mật dưới đây:\n${cleanUrl}`,
        ];

  if (cleanNote) {
    blocks.push(cleanNote);
  }

  const notes: string[] = [];
  if (count > 0 && maxCount > 0) {
    notes.push(
      locale === 'en'
        ? `Reminder progress: ${count}/${maxCount}.`
        : `Tiến độ nhắc tự động: ${count}/${maxCount}.`,
    );
  }
  if (cleanExpiry) {
    notes.push(locale === 'en' ? `Signing deadline: ${cleanExpiry}.` : `Hạn ký: ${cleanExpiry}.`);
  }
  if (input.requireEmailOtp) {
    notes.push(
      locale === 'en'
        ? 'Enter the 6-digit OTP sent to your registered email when opening the document.'
        : 'Khi mở tài liệu, vui lòng nhập mã OTP 6 chữ số được gửi tới email đã đăng ký.',
    );
  }
  if (notes.length > 0) {
    blocks.push(locale === 'en' ? `Note: ${notes.join(' ')}` : `Lưu ý: ${notes.join(' ')}`);
  }

  const text = blocks.join('\n\n').trim();
  if (hasNamePlaceholder(text)) {
    return { text: '', length: 0, max, fits: false };
  }
  return {
    text,
    length: text.length,
    max,
    fits: text.length > 0 && text.length <= max,
  };
}

export interface SignZaloRemindPreviewDraftInput extends Omit<SignZaloRemindDraftInput, 'signingUrl'> {
  mintedUrl?: string | null | undefined;
  placeholderUrl: string;
  worstCaseUrl: string;
}

export function buildSignZaloRemindPreviewDraft(input: SignZaloRemindPreviewDraftInput): SignZaloDraftResult {
  const { mintedUrl, placeholderUrl, worstCaseUrl, ...base } = input;
  const cleanMinted = mintedUrl?.trim() ?? '';
  if (cleanMinted) {
    return buildSignZaloRemindDraft({ ...base, signingUrl: cleanMinted });
  }
  const preview = buildSignZaloRemindDraft({ ...base, signingUrl: placeholderUrl });
  const budget = buildSignZaloRemindDraft({ ...base, signingUrl: worstCaseUrl });
  return {
    text: preview.text,
    length: Math.max(preview.length, budget.length),
    max: preview.max,
    fits: preview.fits && budget.fits,
  };
}

export interface SignZaloCompletedDraftInput {
  envelopeTitle: string;
  signerName?: string | null | undefined;
  sealedAtText?: string | null | undefined;
  certificateCode?: string | null | undefined;
  verifyUrl?: string | null | undefined;
  locale?: 'vi' | 'en' | undefined;
  max?: number | undefined;
}

/**
 * Builds a deterministic Zalo OA completion notice for a sealed envelope.
 * Never includes any private PDF download link or raw storage token; may include the public zero-login verification URL.
 */
export function buildSignZaloCompletedDraft(input: SignZaloCompletedDraftInput): SignZaloDraftResult {
  const max = input.max ?? SIGN_ZALO_DRAFT_MAX;
  const locale = input.locale === 'en' ? 'en' : 'vi';
  const cleanTitle = sanitizeOneLine(input.envelopeTitle) || (locale === 'en' ? 'Signing document' : 'Tài liệu ký kết');
  const cleanSigner = input.signerName ? sanitizeOneLine(input.signerName) : '';
  const cleanSealedAt = input.sealedAtText ? sanitizeOneLine(input.sealedAtText) : '';
  const cleanCertificateCode = input.certificateCode ? sanitizeOneLine(input.certificateCode).toUpperCase() : '';
  const cleanVerifyUrl = input.verifyUrl ? sanitizeSigningUrl(input.verifyUrl) : '';

  const verifyLines: string[] = [];
  if (cleanCertificateCode) {
    verifyLines.push(
      locale === 'en'
        ? `Seal certificate code: ${cleanCertificateCode}`
        : `Mã chứng chỉ niêm phong: ${cleanCertificateCode}`,
    );
  }
  if (cleanVerifyUrl) {
    verifyLines.push(
      locale === 'en'
        ? `Verify original integrity at: ${cleanVerifyUrl}`
        : `Tra cứu xác thực bản gốc tại: ${cleanVerifyUrl}`,
    );
  }

  const blocks: string[] =
    locale === 'en'
      ? [
          cleanSigner ? `Dear ${cleanSigner},` : 'Hello,',
          `We are pleased to confirm that "${cleanTitle}" has been completed and sealed by all parties.`,
          ...(cleanSealedAt ? [`Completed and sealed on: ${cleanSealedAt}.`] : []),
          ...(verifyLines.length > 0 ? [verifyLines.join('\n')] : []),
          'Thank you for your cooperation. The sealed copy has been archived safely and sent via your registered email if applicable.',
        ]
      : [
          cleanSigner ? `Kính gửi ${cleanSigner},` : 'Kính chào Quý khách,',
          `Xin thông báo hồ sơ "${cleanTitle}" đã được các bên hoàn tất ký kết và niêm phong hợp lệ.`,
          ...(cleanSealedAt ? [`Thời điểm hoàn tất và niêm phong: ${cleanSealedAt}.`] : []),
          ...(verifyLines.length > 0 ? [verifyLines.join('\n')] : []),
          'Cảm ơn Anh/Chị đã phối hợp. Bản hoàn tất đã được lưu trữ an toàn và gửi qua email đã đăng ký (nếu có).',
        ];

  const text = blocks.join('\n\n').trim();
  if (hasNamePlaceholder(text)) {
    return { text: '', length: 0, max, fits: false };
  }
  return {
    text,
    length: text.length,
    max,
    fits: text.length > 0 && text.length <= max,
  };
}

const VERIFY_QR_PNG_DEFAULT_SIZE = 512;

/** Converts an inline QR SVG path to a crisp high-contrast PNG and triggers a browser download (zero external requests). */
export async function downloadQrSvgAsPng(input: {
  viewBox: string;
  pathD: string;
  filename: string;
  size?: number;
}): Promise<boolean> {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Image === 'undefined') {
    return false;
  }
  const size = input.size ?? VERIFY_QR_PNG_DEFAULT_SIZE;
  const svgMarkup = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${input.viewBox}" width="${size}" height="${size}" shape-rendering="crispEdges">`,
    `<path d="${input.pathD}" />`,
    '</svg>',
  ].join('');

  const svgBlob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
  const objectUrl = URL.createObjectURL(svgBlob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('QR_SVG_LOAD_FAILED'));
      el.src = objectUrl;
    });

    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(img, 0, 0, size, size);

    const pngUrl = canvas.toDataURL('image/png');
    const anchor = document.createElement('a');
    anchor.href = pngUrl;
    anchor.download = input.filename;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return true;
  } catch {
    return false;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
