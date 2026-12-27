// SPDX-License-Identifier: AGPL-3.0-only
// Wave 48A (Slice 159, #12779): Pure deterministic helpers for Envelope Print & Physical
// Filing Cover Sheet (Phieu luu ho so giay A4) for Vietnam OPC/SME accounting and tax binders.
// Zero React imports, zero network calls, 100% deterministic / AI-off, strictly XSS-escaped.
import { safeQrSvgPath } from '../../lib/qr-svg.ts';
import { getVietnamTodayYmd } from '../../lib/sign-archive-organizer.ts';
import { redactCoverSheetText } from './envelope-cover-sheet.ts';
import {
  VERIFY_QR_PATH,
  buildVerifyQrUrl,
  formatShortSha256,
  normalizeVerifySha256,
} from './verify-fragment.ts';
import { stripMstFromRoleLabel, validateVietnamMst } from './vietnam-mst.ts';

export type FilingCoverLocale = 'vi' | 'en';

export const FILING_COVER_MAX_PARTY_ROWS = 10;

const VN_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}]/gu;
const CERTIFICATE_CODE_RE = /^[A-Z0-9][A-Z0-9-]{3,63}$/;
const MST_FIELD_HINT_RE =
  /(?<![\p{L}\p{N}])(?:mst|tax[_ -]?id|tax[_ -]?code|ma[_ -]?so[_ -]?thue|mã\s*số\s*thuế)(?![\p{L}\p{N}])/iu;
const ROLE_LABEL_MST_RE = /(?:^|\()MST\s+(\d{10}(?:-\d{3}|\d{3})?)(?:\)|$)/i;

const TITLE_MAX_CHARS = 240;
const ORG_MAX_CHARS = 160;
const NAME_MAX_CHARS = 100;
const ROLE_MAX_CHARS = 100;
const ARCHIVE_SHORT_MAX_CHARS = 120;
const ARCHIVE_NOTE_MAX_CHARS = 300;
const FILENAME_SLUG_MAX_CHARS = 48;
const QR_QUIET_ZONE = 4;

export interface FilingArchiveMetadata {
  readonly binderCode: string;
  readonly shelfLocation: string;
  readonly keeperNote: string;
}

export interface FilingCoverEnvelopeInput {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly certificateCode?: string | null | undefined;
  readonly sealedSha256?: string | null | undefined;
  readonly sourceSha256?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly createdAt?: string | null | undefined;
  readonly pageCount?: number | null | undefined;
  readonly sealStatus?: string | null | undefined;
}

export interface FilingCoverPartyInput {
  readonly id: string;
  readonly name: string;
  readonly roleLabel?: string | null | undefined;
  readonly signerRole?: string | null | undefined;
  readonly routingOrder?: number | null | undefined;
  readonly status?: string | null | undefined;
  readonly signedAt?: string | null | undefined;
  readonly taxId?: string | null | undefined;
}

export interface FilingCoverFieldLike {
  readonly signerId?: string | null | undefined;
  readonly fieldKey?: string | null | undefined;
  readonly label?: string | null | undefined;
  readonly valueText?: string | null | undefined;
}

export interface BuildFilingCoverSheetInput {
  readonly envelope: FilingCoverEnvelopeInput;
  readonly parties: readonly FilingCoverPartyInput[];
  readonly fields?: readonly FilingCoverFieldLike[] | null | undefined;
  readonly orgName?: string | null | undefined;
  readonly orgTaxId?: string | null | undefined;
  readonly origin?: string | null | undefined;
  readonly locale: FilingCoverLocale;
  readonly archive?: Partial<FilingArchiveMetadata> | null | undefined;
  readonly generatedAtIso?: string | null | undefined;
}

export interface FilingCoverPartyRow {
  readonly id: string;
  readonly order: number;
  readonly name: string;
  readonly role: string;
  readonly taxId: string | null;
  readonly signedAtIct: string | null;
}

export interface FilingCoverQrData {
  readonly viewBox: string;
  readonly d: string;
  readonly size: number;
}

export interface FilingCoverSheetModel {
  readonly locale: FilingCoverLocale;
  readonly envelopeId: string;
  readonly orgName: string | null;
  readonly orgTaxId: string | null;
  readonly contractTitle: string;
  readonly contractCode: string | null;
  readonly status: string;
  readonly sealStatus: string | null;
  readonly pageCount: number | null;
  readonly completedAtIct: string | null;
  readonly generatedAtIct: string | null;
  readonly parties: readonly FilingCoverPartyRow[];
  readonly totalParties: number;
  readonly omittedPartiesCount: number;
  readonly documentSha256: string | null;
  readonly shortSha256: string | null;
  readonly sha256Source: 'sealed' | 'source' | null;
  readonly verifyUrl: string | null;
  readonly verifyPath: string | null;
  readonly qr: FilingCoverQrData | null;
  readonly archive: FilingArchiveMetadata;
}

/** Escapes all HTML-significant characters so untrusted values are strictly XSS-safe. */
export function escapeFilingCoverHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function cleanSingleLine(value: string | null | undefined, maxLength: number): string {
  const redacted = redactCoverSheetText(value);
  const cleaned = redacted.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function cleanMultilineNote(value: string | null | undefined, maxLength: number): string {
  const redacted = redactCoverSheetText(value);
  const normalized = redacted
    .replace(/\r\n?/g, '\n')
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

function normalizeTaxId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const mstCheck = validateVietnamMst(trimmed);
  if (mstCheck.valid && mstCheck.normalized) return mstCheck.normalized;
  const cleaned = cleanSingleLine(raw, 32);
  return cleaned || null;
}

function extractMstFromRoleLabel(roleLabel: string | null | undefined): string | null {
  if (typeof roleLabel !== 'string' || !roleLabel.trim()) return null;
  const match = ROLE_LABEL_MST_RE.exec(roleLabel.trim());
  if (!match?.[1]) return null;
  const check = validateVietnamMst(match[1]);
  return check.valid && check.normalized ? check.normalized : null;
}

/** Formats an ISO timestamp in Vietnam ICT timezone (Asia/Ho_Chi_Minh, GMT+7). */
export function formatFilingCoverTimestamp(
  iso: string | null | undefined,
  locale: FilingCoverLocale,
): string | null {
  if (typeof iso !== 'string' || !iso.trim()) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'vi-VN', {
    timeZone: VN_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(parsed);
}

/** Sanitizes a contract title and optional code into a safe downloadable `.html` filename. */
export function buildFilingCoverFilename(
  title: string | null | undefined,
  code?: string | null | undefined,
  dateIso?: string | null | undefined,
): string {
  const source = [code, title].filter((part) => typeof part === 'string' && part.trim().length > 0).join('-');
  const ascii = source
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'D')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, FILENAME_SLUG_MAX_CHARS)
    .replace(/-+$/g, '');

  let ymd = getVietnamTodayYmd();
  if (typeof dateIso === 'string' && dateIso.trim()) {
    const parsed = new Date(dateIso);
    if (!Number.isNaN(parsed.getTime())) {
      ymd = getVietnamTodayYmd(parsed);
    }
  }

  const slug = ascii || 'ho-so-ky';
  return `phieu-luu-ho-so-${slug}-${ymd}.html`;
}

/** Builds a self-contained, XSS-safe inline SVG QR string for the public verify URL. */
export function buildFilingCoverQrSvg(
  verifyUrl: string | null | undefined,
  ariaLabel: string,
): string | null {
  if (typeof verifyUrl !== 'string' || !verifyUrl.trim()) return null;
  const qr = safeQrSvgPath(verifyUrl, QR_QUIET_ZONE);
  if (!qr.ok) return null;
  const safeLabel = escapeFilingCoverHtml(cleanSingleLine(ariaLabel, 140) || 'QR verification code');
  return `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${safeLabel}" viewBox="${qr.viewBox}" width="112" height="112" shape-rendering="crispEdges"><path d="${qr.d}" fill="currentColor" /></svg>`;
}

function extractPartyTaxIdsFromFields(
  fields: readonly FilingCoverFieldLike[] | null | undefined,
): Map<string, string> {
  const bySigner = new Map<string, string>();
  if (!fields || fields.length === 0) return bySigner;
  for (const field of fields) {
    const signerId = typeof field.signerId === 'string' ? field.signerId.trim() : '';
    if (!signerId || bySigner.has(signerId)) continue;
    const hint = `${field.fieldKey ?? ''} ${field.label ?? ''}`.normalize('NFC');
    if (!MST_FIELD_HINT_RE.test(hint)) continue;
    const check = validateVietnamMst(field.valueText);
    if (check.valid && check.normalized) {
      bySigner.set(signerId, check.normalized);
    }
  }
  return bySigner;
}

function defaultRoleLabel(signerRole: string | null | undefined, locale: FilingCoverLocale): string {
  if (signerRole === 'approver') return locale === 'en' ? 'Approver' : 'Người duyệt';
  if (signerRole === 'cc') return locale === 'en' ? 'CC recipient' : 'Người nhận bản sao';
  return locale === 'en' ? 'Signer' : 'Bên ký';
}

/** Builds the deterministic A4 physical filing cover sheet view model. */
export function buildFilingCoverSheetModel(
  input: BuildFilingCoverSheetInput,
): FilingCoverSheetModel {
  const { envelope, locale } = input;
  const sealedSha256 = normalizeVerifySha256(envelope.sealedSha256);
  const sourceSha256 = normalizeVerifySha256(envelope.sourceSha256);
  const documentSha256 = sealedSha256 ?? sourceSha256;
  const sha256Source: 'sealed' | 'source' | null = sealedSha256
    ? 'sealed'
    : sourceSha256
      ? 'source'
      : null;

  const resolvedOrigin =
    input.origin !== undefined
      ? input.origin
      : typeof window !== 'undefined'
        ? (window.location?.origin ?? null)
        : null;

  const verifyUrl = buildVerifyQrUrl(resolvedOrigin, documentSha256);
  const verifyPath = documentSha256 ? `${VERIFY_QR_PATH}#sha256=${documentSha256}` : null;
  const qrRes = verifyUrl ? safeQrSvgPath(verifyUrl, QR_QUIET_ZONE) : null;
  const qr: FilingCoverQrData | null =
    qrRes && qrRes.ok ? { viewBox: qrRes.viewBox, d: qrRes.d, size: qrRes.size } : null;

  const fieldTaxIds = extractPartyTaxIdsFromFields(input.fields);
  const sortedParties = [...input.parties]
    .map((party, index) => ({ party, index }))
    .sort((a, b) => {
      const orderA =
        typeof a.party.routingOrder === 'number' && Number.isFinite(a.party.routingOrder)
          ? a.party.routingOrder
          : Number.MAX_SAFE_INTEGER;
      const orderB =
        typeof b.party.routingOrder === 'number' && Number.isFinite(b.party.routingOrder)
          ? b.party.routingOrder
          : Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
      return a.index - b.index;
    });

  const allParties: FilingCoverPartyRow[] = sortedParties.map(({ party }, idx) => {
    const order =
      typeof party.routingOrder === 'number' &&
      Number.isInteger(party.routingOrder) &&
      party.routingOrder > 0
        ? party.routingOrder
        : idx + 1;
    const roleLabelMst = extractMstFromRoleLabel(party.roleLabel);
    const strippedRole = stripMstFromRoleLabel(party.roleLabel);
    const roleText =
      cleanSingleLine(strippedRole, ROLE_MAX_CHARS) || defaultRoleLabel(party.signerRole, locale);
    const taxId = normalizeTaxId(party.taxId) ?? fieldTaxIds.get(party.id) ?? roleLabelMst ?? null;
    return {
      id: cleanSingleLine(party.id, 64) || `party-${idx + 1}`,
      order,
      name: cleanSingleLine(party.name, NAME_MAX_CHARS) || '-',
      role: roleText,
      taxId,
      signedAtIct: formatFilingCoverTimestamp(party.signedAt, locale),
    };
  });
  const parties = allParties.slice(0, FILING_COVER_MAX_PARTY_ROWS);
  const omittedPartiesCount = Math.max(0, allParties.length - parties.length);

  const generatedIso =
    input.generatedAtIso !== undefined ? input.generatedAtIso : new Date().toISOString();

  const pageCount =
    typeof envelope.pageCount === 'number' &&
    Number.isInteger(envelope.pageCount) &&
    envelope.pageCount > 0
      ? envelope.pageCount
      : null;

  return {
    locale,
    envelopeId: cleanSingleLine(envelope.id, 64),
    orgName: cleanSingleLine(input.orgName, ORG_MAX_CHARS) || null,
    orgTaxId: normalizeTaxId(input.orgTaxId),
    contractTitle:
      cleanSingleLine(envelope.title, TITLE_MAX_CHARS) ||
      (locale === 'en' ? 'Completed contract' : 'Hợp đồng đã hoàn tất'),
    contractCode: normalizeContractCode(envelope.certificateCode),
    status: cleanSingleLine(envelope.status, 32) || 'completed',
    sealStatus: cleanSingleLine(envelope.sealStatus, 32) || null,
    pageCount,
    completedAtIct: formatFilingCoverTimestamp(envelope.completedAt, locale),
    generatedAtIct: formatFilingCoverTimestamp(generatedIso, locale),
    parties,
    totalParties: allParties.length,
    omittedPartiesCount,
    documentSha256,
    shortSha256: documentSha256 ? formatShortSha256(documentSha256, 12) : null,
    sha256Source,
    verifyUrl,
    verifyPath,
    qr,
    archive: {
      binderCode: cleanSingleLine(input.archive?.binderCode, ARCHIVE_SHORT_MAX_CHARS),
      shelfLocation: cleanSingleLine(input.archive?.shelfLocation, ARCHIVE_SHORT_MAX_CHARS),
      keeperNote: cleanMultilineNote(input.archive?.keeperNote, ARCHIVE_NOTE_MAX_CHARS),
    },
  };
}

/** Builds a self-contained, script-free, XSS-escaped printable A4 HTML cover sheet. */
export function buildFilingCoverSheetHtml(model: FilingCoverSheetModel): string {
  const isEn = model.locale === 'en';
  const lang = isEn ? 'en' : 'vi';

  const copy = isEn
    ? {
        heading: 'Physical Filing Cover Sheet (A4)',
        kicker: 'Electronic signing paper archive record',
        orgLabel: 'Organization',
        orgTaxIdLabel: 'Tax ID (MST)',
        metadataSection: 'Contract & sealing details',
        contractCodeLabel: 'Contract / certificate code',
        envelopeIdLabel: 'Envelope ID',
        completedAtLabel: 'Completed at (ICT)',
        pageCountLabel: 'Page count',
        archiveSection: 'Physical archive metadata',
        binderLabel: 'Binder / folder code',
        shelfLabel: 'Cabinet / shelf location',
        keeperLabel: 'Keeper note',
        partiesSection: 'Signing parties & Tax ID (MST)',
        colOrder: '#',
        colParty: 'Party / Signer',
        colRole: 'Role',
        colTaxId: 'Tax ID (MST)',
        colSignedAt: 'Signed at (ICT)',
        emptyParties: 'No signing parties recorded.',
        omittedParties: (count: number) =>
          `And ${count} more signing parties (see full audit certificate).`,
        verifySection: 'Cryptographic integrity & QR verification',
        sha256SealedLabel: 'Sealed PDF SHA-256',
        sha256SourceLabel: 'Document SHA-256',
        sha256Missing: 'No SHA-256 digest available.',
        verifyUrlLabel: 'Public verification link',
        qrCaption: 'Scan to verify sealed PDF',
        qrUnavailable: 'QR unavailable',
        qrAria: `Verification QR code for ${model.contractTitle}`,
        footerPrefix: 'Printed at (ICT)',
        footerSafety: 'Contains no signing links, OTPs, or secrets.',
        sigPrepared: 'Prepared by',
        sigFiled: 'Received & filed by',
        sigHint: '(Sign and print full name)',
        notRecorded: '-',
      }
    : {
        heading: 'Phiếu lưu hồ sơ giấy (A4)',
        kicker: 'Bìa kẹp hồ sơ giấy đối chiếu ký điện tử',
        orgLabel: 'Đơn vị lưu trữ',
        orgTaxIdLabel: 'Mã số thuế (MST)',
        metadataSection: 'Thông tin hợp đồng & niêm phong',
        contractCodeLabel: 'Mã chứng chỉ / số hồ sơ',
        envelopeIdLabel: 'Mã hồ sơ hệ thống',
        completedAtLabel: 'Hoàn tất lúc (GMT+7)',
        pageCountLabel: 'Số trang',
        archiveSection: 'Thông tin lưu kho hồ sơ giấy',
        binderLabel: 'Mã bìa còng / tập hồ sơ',
        shelfLabel: 'Vị trí tủ / kệ lưu trữ',
        keeperLabel: 'Ghi chú người giữ hồ sơ',
        partiesSection: 'Các bên tham gia ký & Mã số thuế (MST)',
        colOrder: 'STT',
        colParty: 'Họ tên / Đại diện',
        colRole: 'Vai trò',
        colTaxId: 'Mã số thuế (MST)',
        colSignedAt: 'Thời điểm ký (GMT+7)',
        emptyParties: 'Chưa có thông tin các bên ký.',
        omittedParties: (count: number) =>
          `Và ${count} bên tham gia khác (xem đầy đủ trong chứng chỉ kiểm toán).`,
        verifySection: 'Đối chiếu toàn vẹn SHA-256 & mã QR',
        sha256SealedLabel: 'Mã băm SHA-256 bản PDF đã niêm phong',
        sha256SourceLabel: 'Mã băm SHA-256 tài liệu',
        sha256Missing: 'Chưa có mã băm SHA-256.',
        verifyUrlLabel: 'Liên kết đối chiếu công khai',
        qrCaption: 'Quét QR để đối chiếu bản PDF',
        qrUnavailable: 'Chưa có mã QR',
        qrAria: `Mã QR đối chiếu hồ sơ ${model.contractTitle}`,
        footerPrefix: 'Xuất phiếu lúc (GMT+7)',
        footerSafety: 'Không chứa liên kết ký, mã OTP hay bí mật.',
        sigPrepared: 'Người lập phiếu lưu',
        sigFiled: 'Người nhận lưu hồ sơ',
        sigHint: '(Ký và ghi rõ họ tên)',
        notRecorded: '-',
      };

  const partyRowsHtml =
    model.parties.length === 0
      ? `<tr><td colspan="5" class="empty">${escapeFilingCoverHtml(copy.emptyParties)}</td></tr>`
      : model.parties
          .map(
            (party) => `<tr>
  <td class="num">${escapeFilingCoverHtml(String(party.order))}</td>
  <td><strong>${escapeFilingCoverHtml(party.name)}</strong></td>
  <td>${escapeFilingCoverHtml(party.role)}</td>
  <td class="mono">${escapeFilingCoverHtml(party.taxId ?? copy.notRecorded)}</td>
  <td class="num">${escapeFilingCoverHtml(party.signedAtIct ? `${party.signedAtIct} (GMT+7)` : copy.notRecorded)}</td>
</tr>`,
          )
          .join('\n');

  const qrSvg = buildFilingCoverQrSvg(model.verifyUrl, copy.qrAria);
  const qrHtml = qrSvg
    ? `<div class="qr-box">${qrSvg}<div class="qr-caption">${escapeFilingCoverHtml(copy.qrCaption)}</div></div>`
    : `<div class="qr-box qr-empty">${escapeFilingCoverHtml(copy.qrUnavailable)}</div>`;

  const shaLabel =
    model.sha256Source === 'sealed' ? copy.sha256SealedLabel : copy.sha256SourceLabel;
  const verifyDisplay = model.verifyUrl ?? model.verifyPath;
  const keeperHtml = model.archive.keeperNote
    ? escapeFilingCoverHtml(model.archive.keeperNote).replaceAll('\n', '<br />')
    : escapeFilingCoverHtml(copy.notRecorded);

  const orgLineHtml = model.orgName
    ? `<div class="org">${escapeFilingCoverHtml(model.orgName)}${
        model.orgTaxId
          ? ` <span class="mono">(${escapeFilingCoverHtml(copy.orgTaxIdLabel)}: ${escapeFilingCoverHtml(model.orgTaxId)})</span>`
          : ''
      }</div>`
    : '';

  const pageCountHtml =
    model.pageCount !== null
      ? `<div class="meta-item"><div class="label">${escapeFilingCoverHtml(copy.pageCountLabel)}</div><div class="value num-left">${escapeFilingCoverHtml(String(model.pageCount))}</div></div>`
      : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeFilingCoverHtml(`${copy.heading} - ${model.contractTitle}`)}</title>
<style>
@page { size: A4 portrait; margin: 12mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: CanvasText; background: Canvas; margin: 0; padding: 16px; font-size: 11.5px; line-height: 1.42; }
.sheet { max-width: 186mm; margin: 0 auto; }
.header { border-bottom: 2px solid currentColor; padding-bottom: 10px; margin-bottom: 12px; }
.kicker { font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.72; }
h1 { margin: 2px 0 4px; font-size: 17px; font-weight: 700; }
.org { font-size: 11.5px; font-weight: 600; }
.contract-title { margin: 6px 0 0; font-size: 14px; font-weight: 700; overflow-wrap: anywhere; }
.section { margin-bottom: 12px; }
.section-title { font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.03em; opacity: 0.76; margin: 0 0 6px; }
.grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; border: 1px solid color-mix(in srgb, currentColor 24%, transparent); border-radius: 6px; padding: 9px 10px; }
.meta-item { min-width: 0; }
.meta-span { grid-column: 1 / -1; }
.label { font-size: 10px; opacity: 0.72; margin-bottom: 2px; }
.value { font-size: 11.5px; font-weight: 600; overflow-wrap: anywhere; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10.5px; word-break: break-all; }
.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.num-left { font-variant-numeric: tabular-nums; }
table { width: 100%; border-collapse: collapse; }
th, td { border: 1px solid color-mix(in srgb, currentColor 24%, transparent); padding: 5px 7px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
th { background: color-mix(in srgb, currentColor 6%, transparent); font-size: 10.5px; font-weight: 600; }
td.empty { text-align: center; opacity: 0.7; padding: 12px; }
.verify { display: flex; justify-content: space-between; align-items: center; gap: 14px; border: 1px solid color-mix(in srgb, currentColor 24%, transparent); border-radius: 6px; padding: 10px; page-break-inside: avoid; }
.verify-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.qr-box { flex-shrink: 0; text-align: center; border: 1px solid color-mix(in srgb, currentColor 20%, transparent); border-radius: 6px; padding: 6px; }
.qr-empty { width: 124px; padding: 18px 8px; font-size: 10px; opacity: 0.7; }
.qr-caption { font-size: 9.5px; opacity: 0.76; margin-top: 4px; max-width: 116px; }
.footer-note { font-size: 10px; opacity: 0.74; margin-top: 4px; }
.signatures { display: grid; grid-template-columns: repeat(2, 1fr); gap: 24px; margin-top: 20px; text-align: center; page-break-inside: avoid; }
.sig-title { font-weight: 700; font-size: 11.5px; }
.sig-hint { font-size: 10px; opacity: 0.72; margin-top: 2px; margin-bottom: 42px; }
@media print { body { padding: 0; } .sheet { max-width: none; } }
</style>
</head>
<body>
<main class="sheet">
  <header class="header">
    <div class="kicker">${escapeFilingCoverHtml(copy.kicker)}</div>
    <h1>${escapeFilingCoverHtml(copy.heading)}</h1>
    ${orgLineHtml}
    <p class="contract-title">${escapeFilingCoverHtml(model.contractTitle)}</p>
  </header>

  <section class="section">
    <h2 class="section-title">${escapeFilingCoverHtml(copy.metadataSection)}</h2>
    <div class="grid">
      <div class="meta-item">
        <div class="label">${escapeFilingCoverHtml(copy.contractCodeLabel)}</div>
        <div class="value mono">${escapeFilingCoverHtml(model.contractCode ?? copy.notRecorded)}</div>
      </div>
      <div class="meta-item">
        <div class="label">${escapeFilingCoverHtml(copy.completedAtLabel)}</div>
        <div class="value num-left">${escapeFilingCoverHtml(model.completedAtIct ? `${model.completedAtIct} (GMT+7)` : copy.notRecorded)}</div>
      </div>
      <div class="meta-item">
        <div class="label">${escapeFilingCoverHtml(copy.envelopeIdLabel)}</div>
        <div class="value mono">${escapeFilingCoverHtml(model.envelopeId || copy.notRecorded)}</div>
      </div>
      ${pageCountHtml}
    </div>
  </section>

  <section class="section">
    <h2 class="section-title">${escapeFilingCoverHtml(copy.archiveSection)}</h2>
    <div class="grid">
      <div class="meta-item">
        <div class="label">${escapeFilingCoverHtml(copy.binderLabel)}</div>
        <div class="value">${escapeFilingCoverHtml(model.archive.binderCode || copy.notRecorded)}</div>
      </div>
      <div class="meta-item">
        <div class="label">${escapeFilingCoverHtml(copy.shelfLabel)}</div>
        <div class="value">${escapeFilingCoverHtml(model.archive.shelfLocation || copy.notRecorded)}</div>
      </div>
      <div class="meta-item meta-span">
        <div class="label">${escapeFilingCoverHtml(copy.keeperLabel)}</div>
        <div class="value">${keeperHtml}</div>
      </div>
    </div>
  </section>

  <section class="section">
    <h2 class="section-title">${escapeFilingCoverHtml(copy.partiesSection)}</h2>
    <table>
      <thead>
        <tr>
          <th class="num">${escapeFilingCoverHtml(copy.colOrder)}</th>
          <th>${escapeFilingCoverHtml(copy.colParty)}</th>
          <th>${escapeFilingCoverHtml(copy.colRole)}</th>
          <th>${escapeFilingCoverHtml(copy.colTaxId)}</th>
          <th class="num">${escapeFilingCoverHtml(copy.colSignedAt)}</th>
        </tr>
      </thead>
      <tbody>
        ${partyRowsHtml}
      </tbody>
    </table>
    ${
      model.omittedPartiesCount > 0
        ? `<p class="footer-note">${escapeFilingCoverHtml(copy.omittedParties(model.omittedPartiesCount))}</p>`
        : ''
    }
  </section>

  <section class="section">
    <h2 class="section-title">${escapeFilingCoverHtml(copy.verifySection)}</h2>
    <div class="verify">
      <div class="verify-info">
        <div>
          <div class="label">${escapeFilingCoverHtml(shaLabel)}</div>
          <div class="mono">${escapeFilingCoverHtml(model.documentSha256 ?? copy.sha256Missing)}</div>
        </div>
        ${
          verifyDisplay
            ? `<div><div class="label">${escapeFilingCoverHtml(copy.verifyUrlLabel)}</div><div class="mono">${escapeFilingCoverHtml(verifyDisplay)}</div></div>`
            : ''
        }
        <div class="footer-note">${escapeFilingCoverHtml(
          model.generatedAtIct
            ? `${copy.footerPrefix}: ${model.generatedAtIct} (GMT+7). ${copy.footerSafety}`
            : copy.footerSafety,
        )}</div>
      </div>
      ${qrHtml}
    </div>
  </section>

  <section class="signatures">
    <div>
      <div class="sig-title">${escapeFilingCoverHtml(copy.sigPrepared)}</div>
      <div class="sig-hint">${escapeFilingCoverHtml(copy.sigHint)}</div>
    </div>
    <div>
      <div class="sig-title">${escapeFilingCoverHtml(copy.sigFiled)}</div>
      <div class="sig-hint">${escapeFilingCoverHtml(copy.sigHint)}</div>
    </div>
  </section>
</main>
</body>
</html>`;
}

/** Downloads a self-contained HTML file to the user's device. */
export function downloadFilingCoverHtml(filename: string, html: string): void {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}
