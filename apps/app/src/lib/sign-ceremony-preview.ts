// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic pre-submit filled draft preview model & watermarked A4 HTML renderer (#8119, Slice 58).
// Zero new dependencies, 100% offline, AI-off, zero raw DOM sinks, zero <script>, strict PNG allowlist.
import {
  formatSignNumericValue,
  type EvaluateSignFieldLogicResult,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import type { PublicSignField, PublicSignViewState } from './sign-api.ts';
import {
  isFieldComplete,
  isFieldFilled,
  type CeremonyFieldAnswer,
} from './sign-ceremony-validation.ts';
import type { SignFieldType } from './sign-fields.ts';

export const SIGN_DRAFT_PREVIEW_PNG_DATA_URL_PATTERN =
  /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;

export const DRAFT_PREVIEW_WATERMARK_VI =
  'BAN XEM TRUOC CHUA KY - KHONG CO GIA TRI PHAP LY';
export const DRAFT_PREVIEW_WATERMARK_EN =
  'UNSEALED DRAFT PREVIEW - NOT LEGALLY BINDING';

export interface CeremonyDraftPreviewDocumentMeta {
  readonly id: string | null;
  readonly docIndex: number;
  readonly title: string;
  readonly pageCount: number;
}

export interface CeremonyDraftPreviewFieldItem {
  readonly fieldId: string;
  readonly fieldType: SignFieldType;
  readonly label: string;
  readonly required: boolean;
  readonly isFilled: boolean;
  readonly isMissingRequired: boolean;
  readonly docKey: string;
  readonly docIndex: number;
  readonly pageNumber: number;
  readonly formattedValue: string | null;
  readonly signaturePngDataUrl: string | null;
  readonly attachmentFilename: string | null;
  readonly pricingPackageName: string | null;
  readonly pricingGrandTotalVnd: string | null;
  readonly pricingSummaryText: string | null;
}

export interface CeremonyDraftPreviewPageGroup {
  readonly pageNumber: number;
  readonly fields: readonly CeremonyDraftPreviewFieldItem[];
}

export interface CeremonyDraftPreviewDocGroup {
  readonly docKey: string;
  readonly docIndex: number;
  readonly title: string;
  readonly pageCount: number;
  readonly pages: readonly CeremonyDraftPreviewPageGroup[];
}

export interface CeremonyDraftPreviewModel {
  readonly locale: 'vi' | 'en';
  readonly orgName: string;
  readonly title: string;
  readonly signerName: string;
  readonly roleLabel: string;
  readonly documentCount: number;
  readonly totalFields: number;
  readonly filledFields: number;
  readonly requiredCount: number;
  readonly filledRequiredCount: number;
  readonly missingRequiredCount: number;
  readonly documents: readonly CeremonyDraftPreviewDocGroup[];
}

export interface CeremonyDraftPreviewHtmlLabels {
  readonly watermarkText: string;
  readonly bannerNotice: string;
  readonly orgLabel: string;
  readonly documentCountLabel: string;
  readonly signerLabel: string;
  readonly roleLabel: string;
  readonly progressLabel: string;
  readonly missingCountLabel: string;
  readonly readyStatusLabel: string;
  readonly pagePrefix: string;
  readonly requiredBadge: string;
  readonly missingBadge: string;
  readonly emptyValue: string;
  readonly signatureAlt: string;
  readonly pricingPackageLabel: string;
  readonly pricingTotalLabel: string;
  readonly attachmentLabel: string;
  readonly noFieldsMessage: string;
  readonly footerDisclaimer: string;
  readonly fieldTypeLabels: Readonly<Record<SignFieldType, string>>;
}

export type CeremonyDraftPreviewViewStateSlice = Pick<
  Extract<PublicSignViewState, { state: 'ready' }>,
  'orgName' | 'title' | 'signerName' | 'roleLabel'
>;

export interface BuildCeremonyDraftPreviewModelInput {
  readonly viewState: CeremonyDraftPreviewViewStateSlice;
  readonly packetDocuments: readonly CeremonyDraftPreviewDocumentMeta[];
  readonly visibleFields: readonly PublicSignField[];
  readonly answers: Readonly<Record<string, CeremonyFieldAnswer>>;
  readonly logicEval?: EvaluateSignFieldLogicResult | undefined;
  readonly locale: string;
}

export function sanitizeSignaturePngDataUrl(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !SIGN_DRAFT_PREVIEW_PNG_DATA_URL_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function escapeDraftPreviewHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function sanitizeDraftPreviewFilename(title: string): string {
  const ascii = title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  const base = ascii || 'ludy-draft';
  return `${base}-draft-preview.html`;
}

function normalizePreviewLocale(locale: string): 'vi' | 'en' {
  return locale.toLowerCase().startsWith('en') ? 'en' : 'vi';
}

function formatVndAmount(raw: string, locale: 'vi' | 'en'): string {
  try {
    const fixed = new Decimal(raw)
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      .toFixed(0);
    const sep = locale === 'en' ? ',' : '.';
    return `${fixed.replace(/\B(?=(\d{3})+(?!\d))/g, sep)} VND`;
  } catch {
    return `${raw} VND`;
  }
}

function formatNumberOrFormula(
  raw: string,
  field: PublicSignField,
  locale: 'vi' | 'en',
): string {
  const currency = field.formula?.currency;
  if (currency === 'VND') {
    return formatVndAmount(raw, locale);
  }
  const decimals = field.formula?.decimals;
  try {
    return formatSignNumericValue(raw, {
      ...(decimals !== undefined ? { decimals } : {}),
      ...(currency !== undefined ? { currency } : {}),
    });
  } catch {
    return raw;
  }
}

export function buildCeremonyDraftPreviewModel(
  input: BuildCeremonyDraftPreviewModelInput,
): CeremonyDraftPreviewModel {
  const locale = normalizePreviewLocale(input.locale);
  const docs: CeremonyDraftPreviewDocumentMeta[] =
    input.packetDocuments.length > 0
      ? [...input.packetDocuments]
      : [
          {
            id: null,
            docIndex: 1,
            title: input.viewState.title,
            pageCount: 1,
          },
        ];

  const docMetaById = new Map<string | null, CeremonyDraftPreviewDocumentMeta>();
  for (const doc of docs) {
    docMetaById.set(doc.id ?? null, doc);
  }
  const fallbackDoc = docs[0]!;
  const fallbackDocId = fallbackDoc.id ?? null;

  interface SortableEntry {
    item: CeremonyDraftPreviewFieldItem;
    yNorm: number;
    xNorm: number;
    orderIndex: number;
  }

  const entries: SortableEntry[] = [];
  let filledFields = 0;
  let requiredCount = 0;
  let filledRequiredCount = 0;
  let missingRequiredCount = 0;

  for (let i = 0; i < input.visibleFields.length; i += 1) {
    const field = input.visibleFields[i]!;
    const answer = input.answers[field.id];
    const resolvedDocId = field.documentId ?? fallbackDocId ?? null;
    const docMeta = docMetaById.get(resolvedDocId) ?? fallbackDoc;
    const docKey = docMeta.id ?? 'doc-1';
    const docIndex = docMeta.docIndex;

    const filled = isFieldFilled(field, answer, input.logicEval);
    const complete = isFieldComplete(field, answer, input.logicEval);
    const isMissingRequired = Boolean(field.required) && !complete;

    if (filled) filledFields += 1;
    if (field.required) {
      requiredCount += 1;
      if (!isMissingRequired) {
        filledRequiredCount += 1;
      } else {
        missingRequiredCount += 1;
      }
    }

    let formattedValue: string | null = null;
    let signaturePngDataUrl: string | null = null;
    let attachmentFilename: string | null = null;
    let pricingPackageName: string | null = null;
    let pricingGrandTotalVnd: string | null = null;
    let pricingSummaryText: string | null = null;

    if (
      field.fieldType === 'signature' ||
      field.fieldType === 'initials' ||
      field.fieldType === 'stamp' ||
      field.fieldType === 'image'
    ) {
      signaturePngDataUrl = sanitizeSignaturePngDataUrl(
        answer?.signaturePngDataUrl,
      );
      if (!signaturePngDataUrl && answer?.signatureTypedText?.trim()) {
        formattedValue = answer.signatureTypedText.trim();
      }
    } else if (field.fieldType === 'checkbox') {
      if (answer?.valueChecked === true) {
        formattedValue = locale === 'en' ? 'Checked' : 'Đã đánh dấu';
      }
    } else if (field.fieldType === 'formula') {
      const rawFormula =
        input.logicEval?.computedFormulas[field.id] ??
        field.valueText?.trim() ??
        '';
      if (rawFormula) {
        formattedValue = formatNumberOrFormula(rawFormula, field, locale);
      }
    } else if (field.fieldType === 'pricing_table') {
      const computed = input.logicEval?.computedPricingTables[field.id];
      if (computed) {
        pricingPackageName = computed.packageName;
        pricingGrandTotalVnd = formatVndAmount(computed.grandTotal, locale);
        pricingSummaryText = computed.summaryText;
        formattedValue = `${computed.packageName} - ${pricingGrandTotalVnd}`;
      } else if (answer?.valueText?.trim()) {
        formattedValue = answer.valueText.trim();
      }
    } else if (field.fieldType === 'attachment') {
      const att = answer?.attachment ?? field.attachment ?? null;
      if (att?.filename) {
        attachmentFilename = att.filename;
        formattedValue = att.filename;
      }
    } else if (field.fieldType === 'number') {
      const rawNum = answer?.valueText?.trim() || field.valueText?.trim() || '';
      if (rawNum) {
        formattedValue = formatNumberOrFormula(rawNum, field, locale);
      }
    } else {
      const rawText =
        answer?.valueText?.trim() || field.valueText?.trim() || '';
      if (rawText) {
        formattedValue = rawText;
      }
    }

    entries.push({
      item: {
        fieldId: field.id,
        fieldType: field.fieldType,
        label: field.label?.trim() ?? '',
        required: field.required,
        isFilled: filled,
        isMissingRequired,
        docKey,
        docIndex,
        pageNumber: field.pageNumber,
        formattedValue,
        signaturePngDataUrl,
        attachmentFilename,
        pricingPackageName,
        pricingGrandTotalVnd,
        pricingSummaryText,
      },
      yNorm: field.yNorm,
      xNorm: field.xNorm,
      orderIndex: i,
    });
  }

  entries.sort((a, b) => {
    if (a.item.docIndex !== b.item.docIndex) {
      return a.item.docIndex - b.item.docIndex;
    }
    if (a.item.pageNumber !== b.item.pageNumber) {
      return a.item.pageNumber - b.item.pageNumber;
    }
    if (a.yNorm !== b.yNorm) return a.yNorm - b.yNorm;
    if (a.xNorm !== b.xNorm) return a.xNorm - b.xNorm;
    return a.orderIndex - b.orderIndex;
  });

  const docGroupsMap = new Map<
    string,
    {
      docKey: string;
      docIndex: number;
      title: string;
      pageCount: number;
      pagesMap: Map<number, CeremonyDraftPreviewFieldItem[]>;
    }
  >();

  for (const doc of docs) {
    const key = doc.id ?? 'doc-1';
    docGroupsMap.set(key, {
      docKey: key,
      docIndex: doc.docIndex,
      title: doc.title,
      pageCount: Math.max(1, doc.pageCount),
      pagesMap: new Map(),
    });
  }

  for (const entry of entries) {
    let group = docGroupsMap.get(entry.item.docKey);
    if (!group) {
      group = {
        docKey: entry.item.docKey,
        docIndex: entry.item.docIndex,
        title: input.viewState.title,
        pageCount: Math.max(1, entry.item.pageNumber),
        pagesMap: new Map(),
      };
      docGroupsMap.set(entry.item.docKey, group);
    }
    const existingPage = group.pagesMap.get(entry.item.pageNumber);
    if (existingPage) {
      existingPage.push(entry.item);
    } else {
      group.pagesMap.set(entry.item.pageNumber, [entry.item]);
    }
  }

  const documents: CeremonyDraftPreviewDocGroup[] = Array.from(
    docGroupsMap.values(),
  )
    .sort((a, b) => a.docIndex - b.docIndex)
    .map((group) => ({
      docKey: group.docKey,
      docIndex: group.docIndex,
      title: group.title,
      pageCount: group.pageCount,
      pages: Array.from(group.pagesMap.entries())
        .sort(([pageA], [pageB]) => pageA - pageB)
        .map(([pageNumber, fields]) => ({
          pageNumber,
          fields,
        })),
    }));

  return {
    locale,
    orgName: input.viewState.orgName,
    title: input.viewState.title,
    signerName: input.viewState.signerName,
    roleLabel: input.viewState.roleLabel,
    documentCount: docs.length,
    totalFields: entries.length,
    filledFields,
    requiredCount,
    filledRequiredCount,
    missingRequiredCount,
    documents,
  };
}

export function defaultDraftPreviewHtmlLabels(
  locale: 'vi' | 'en',
): CeremonyDraftPreviewHtmlLabels {
  if (locale === 'en') {
    return {
      watermarkText: DRAFT_PREVIEW_WATERMARK_EN,
      bannerNotice:
        'Unsealed draft preview only. Not legally binding until submitted and sealed.',
      orgLabel: 'Sender organization',
      documentCountLabel: 'Documents in packet',
      signerLabel: 'Signer',
      roleLabel: 'Role',
      progressLabel: 'Required fields completed',
      missingCountLabel: 'Missing required fields',
      readyStatusLabel: 'All required fields completed',
      pagePrefix: 'Page',
      requiredBadge: 'Required',
      missingBadge: 'Missing',
      emptyValue: 'Not filled yet',
      signatureAlt: 'Signature preview',
      pricingPackageLabel: 'Selected package',
      pricingTotalLabel: 'Grand total',
      attachmentLabel: 'Attachment',
      noFieldsMessage: 'No visible fields on this document.',
      footerDisclaimer:
        'Generated locally in your browser before submission. This preview is unsealed and carries no legal weight.',
      fieldTypeLabels: {
        signature: 'Signature',
        initials: 'Initials',
        stamp: 'Stamp',
        date: 'Date',
        text: 'Text',
        number: 'Number',
        formula: 'Formula',
        checkbox: 'Checkbox',
        dropdown: 'Dropdown',
        radio: 'Choice',
        attachment: 'Attachment',
        pricing_table: 'Pricing table',
        image: 'Image',
      },
    };
  }
  return {
    watermarkText: DRAFT_PREVIEW_WATERMARK_VI,
    bannerNotice:
      'Bản xem trước chưa ký, chưa đóng dấu niêm phong và không có giá trị pháp lý.',
    orgLabel: 'Đơn vị gửi',
    documentCountLabel: 'Số tài liệu trong bộ hồ sơ',
    signerLabel: 'Người ký',
    roleLabel: 'Vai trò',
    progressLabel: 'Ô bắt buộc đã điền',
    missingCountLabel: 'Ô bắt buộc còn thiếu',
    readyStatusLabel: 'Đã điền đủ tất cả ô bắt buộc',
    pagePrefix: 'Trang',
    requiredBadge: 'Bắt buộc',
    missingBadge: 'Còn thiếu',
    emptyValue: 'Chưa điền',
    signatureAlt: 'Ảnh chữ ký xem trước',
    pricingPackageLabel: 'Gói đã chọn',
    pricingTotalLabel: 'Tổng cộng',
    attachmentLabel: 'Tệp đính kèm',
    noFieldsMessage: 'Không có ô ký hiển thị trong tài liệu này.',
    footerDisclaimer:
      'Bản xem trước được tạo trực tiếp trên trình duyệt trước khi gửi ký, chưa niêm phong và không có giá trị pháp lý.',
    fieldTypeLabels: {
      signature: 'Chữ ký',
      initials: 'Ký nháy',
      stamp: 'Con dấu',
      date: 'Ngày ký',
      text: 'Văn bản',
      number: 'Số',
      formula: 'Công thức',
      checkbox: 'Hộp chọn',
      dropdown: 'Danh sách chọn',
      radio: 'Lựa chọn',
      attachment: 'Tệp đính kèm',
      pricing_table: 'Bảng giá',
      image: 'Ảnh chèn',
    },
  };
}

export function renderWatermarkedDraftPreviewHtml(
  model: CeremonyDraftPreviewModel,
  labelOverrides?: Partial<CeremonyDraftPreviewHtmlLabels>,
): string {
  const defaults = defaultDraftPreviewHtmlLabels(model.locale);
  const labels: CeremonyDraftPreviewHtmlLabels = {
    ...defaults,
    ...labelOverrides,
    fieldTypeLabels: {
      ...defaults.fieldTypeLabels,
      ...labelOverrides?.fieldTypeLabels,
    },
  };

  const lang = model.locale === 'en' ? 'en' : 'vi';
  const safeWatermark = escapeDraftPreviewHtml(labels.watermarkText);

  const watermarkCells = Array.from({ length: 12 }, () =>
    `<span class="wm-item">${safeWatermark}</span>`,
  ).join('\n');

  const docsHtml = model.documents
    .map((doc) => {
      const docHeading =
        model.documentCount > 1
          ? `#${String(doc.docIndex)} - ${doc.title}`
          : doc.title;

      if (doc.pages.length === 0) {
        return `<section class="doc-section">
  <h2>${escapeDraftPreviewHtml(docHeading)}</h2>
  <p class="empty-doc">${escapeDraftPreviewHtml(labels.noFieldsMessage)}</p>
</section>`;
      }

      const pagesHtml = doc.pages
        .map((page) => {
          const rowsHtml = page.fields
            .map((field) => {
              const typeLabel =
                labels.fieldTypeLabels[field.fieldType] ?? field.fieldType;
              const fieldTitle = field.label || typeLabel;
              const badges: string[] = [];
              if (field.required) {
                badges.push(
                  `<span class="badge">${escapeDraftPreviewHtml(labels.requiredBadge)}</span>`,
                );
              }
              if (field.isMissingRequired) {
                badges.push(
                  `<span class="badge badge-missing">${escapeDraftPreviewHtml(labels.missingBadge)}</span>`,
                );
              }

              let valueHtml = '';
              const safePng = sanitizeSignaturePngDataUrl(
                field.signaturePngDataUrl,
              );
              if (safePng) {
                valueHtml = `<div class="sig-box"><img src="${safePng}" alt="${escapeDraftPreviewHtml(labels.signatureAlt)}" /></div>`;
              } else if (field.pricingPackageName && field.pricingGrandTotalVnd) {
                valueHtml = `<div class="val-stack">
  <div><strong>${escapeDraftPreviewHtml(labels.pricingPackageLabel)}:</strong> ${escapeDraftPreviewHtml(field.pricingPackageName)}</div>
  <div class="num"><strong>${escapeDraftPreviewHtml(labels.pricingTotalLabel)}:</strong> ${escapeDraftPreviewHtml(field.pricingGrandTotalVnd)}</div>
</div>`;
              } else if (field.attachmentFilename) {
                valueHtml = `<div class="val-text">${escapeDraftPreviewHtml(labels.attachmentLabel)}: <strong>${escapeDraftPreviewHtml(field.attachmentFilename)}</strong></div>`;
              } else if (field.formattedValue) {
                valueHtml = `<div class="val-text">${escapeDraftPreviewHtml(field.formattedValue)}</div>`;
              } else {
                valueHtml = `<div class="val-empty">${escapeDraftPreviewHtml(labels.emptyValue)}</div>`;
              }

              return `<div class="field-row${field.isMissingRequired ? ' is-missing' : ''}">
  <div class="field-meta">
    <div class="field-label">${escapeDraftPreviewHtml(fieldTitle)}</div>
    <div class="field-type">${escapeDraftPreviewHtml(typeLabel)} ${badges.join(' ')}</div>
  </div>
  <div class="field-value">${valueHtml}</div>
</div>`;
            })
            .join('\n');

          return `<div class="page-block">
  <h3>${escapeDraftPreviewHtml(`${labels.pagePrefix} ${String(page.pageNumber)}`)}</h3>
  <div class="field-list">
${rowsHtml}
  </div>
</div>`;
        })
        .join('\n');

      return `<section class="doc-section">
  <h2>${escapeDraftPreviewHtml(docHeading)}</h2>
${pagesHtml}
</section>`;
    })
    .join('\n');

  const progressText = `${String(model.filledRequiredCount)} / ${String(model.requiredCount)}`;
  const statusText =
    model.missingRequiredCount > 0
      ? `${labels.missingCountLabel}: ${String(model.missingRequiredCount)}`
      : labels.readyStatusLabel;

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeDraftPreviewHtml(model.title)} - ${safeWatermark}</title>
<style>
@page { size: A4 portrait; margin: 14mm; }
* { box-sizing: border-box; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  color: CanvasText;
  background: Canvas;
  margin: 0;
  padding: 20px;
  font-size: 13px;
  line-height: 1.5;
  position: relative;
}
.wm-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 0;
  overflow: hidden;
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 72px 40px;
  align-content: space-around;
  justify-items: center;
  padding: 24px;
}
.wm-item {
  transform: rotate(-28deg);
  font-size: 16px;
  font-weight: 800;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  opacity: 0.11;
  text-align: center;
  user-select: none;
}
.sheet {
  position: relative;
  z-index: 1;
  max-width: 780px;
  margin: 0 auto;
}
.banner {
  border: 2px dashed currentColor;
  background: color-mix(in srgb, currentColor 7%, transparent);
  padding: 12px 14px;
  border-radius: 8px;
  margin-bottom: 16px;
  text-align: center;
}
.banner-wm {
  font-size: 14px;
  font-weight: 800;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.banner-sub {
  font-size: 12px;
  opacity: 0.85;
  margin-top: 4px;
}
.header {
  border-bottom: 2px solid currentColor;
  padding-bottom: 12px;
  margin-bottom: 16px;
}
.org {
  font-size: 12px;
  font-weight: 600;
  opacity: 0.78;
}
h1 {
  margin: 4px 0 10px;
  font-size: 20px;
  font-weight: 700;
}
.meta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 16px;
  font-size: 12px;
}
.meta-item strong { font-weight: 600; }
.doc-section {
  margin-top: 18px;
}
h2 {
  font-size: 14px;
  font-weight: 700;
  margin: 0 0 10px;
  padding-bottom: 4px;
  border-bottom: 1px solid color-mix(in srgb, currentColor 22%, transparent);
}
.page-block {
  margin-bottom: 14px;
  break-inside: avoid;
}
h3 {
  font-size: 12px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  opacity: 0.75;
  margin: 0 0 6px;
}
.field-list {
  border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
  border-radius: 8px;
  overflow: hidden;
}
.field-row {
  display: grid;
  grid-template-columns: minmax(160px, 38%) 1fr;
  gap: 12px;
  padding: 10px 12px;
  border-top: 1px solid color-mix(in srgb, currentColor 14%, transparent);
  align-items: start;
}
.field-row:first-child { border-top: none; }
.field-row.is-missing {
  background: color-mix(in srgb, currentColor 5%, transparent);
}
.field-label { font-weight: 600; word-break: break-word; }
.field-type {
  font-size: 11px;
  opacity: 0.75;
  margin-top: 2px;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: center;
}
.badge {
  display: inline-block;
  border: 1px solid color-mix(in srgb, currentColor 35%, transparent);
  border-radius: 4px;
  padding: 0 5px;
  font-size: 10px;
  font-weight: 600;
}
.badge-missing {
  border-style: dashed;
  font-weight: 700;
}
.field-value { word-break: break-word; }
.val-text { font-weight: 500; }
.val-empty { font-style: italic; opacity: 0.65; }
.val-stack { display: flex; flex-direction: column; gap: 2px; }
.num { font-variant-numeric: tabular-nums; }
.sig-box {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
  border-radius: 6px;
  padding: 6px 10px;
  background: Canvas;
}
.sig-box img {
  max-height: 56px;
  max-width: 220px;
  object-fit: contain;
  display: block;
}
.empty-doc { font-style: italic; opacity: 0.7; margin: 4px 0; }
.footer {
  margin-top: 24px;
  padding-top: 10px;
  border-top: 1px solid color-mix(in srgb, currentColor 20%, transparent);
  font-size: 11px;
  opacity: 0.72;
  text-align: center;
}
@media print {
  body {
    padding: 0;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .wm-layer { position: fixed; }
}
</style>
</head>
<body>
<div class="wm-layer" aria-hidden="true">
${watermarkCells}
</div>
<main class="sheet">
  <div class="banner">
    <div class="banner-wm">${safeWatermark}</div>
    <div class="banner-sub">${escapeDraftPreviewHtml(labels.bannerNotice)}</div>
  </div>

  <header class="header">
    <div class="org">${escapeDraftPreviewHtml(labels.orgLabel)}: ${escapeDraftPreviewHtml(model.orgName)}</div>
    <h1>${escapeDraftPreviewHtml(model.title)}</h1>
    <div class="meta-grid">
      <div class="meta-item"><strong>${escapeDraftPreviewHtml(labels.signerLabel)}:</strong> ${escapeDraftPreviewHtml(model.signerName)}</div>
      <div class="meta-item"><strong>${escapeDraftPreviewHtml(labels.roleLabel)}:</strong> ${escapeDraftPreviewHtml(model.roleLabel || '-')}</div>
      <div class="meta-item"><strong>${escapeDraftPreviewHtml(labels.documentCountLabel)}:</strong> <span class="num">${String(model.documentCount)}</span></div>
      <div class="meta-item"><strong>${escapeDraftPreviewHtml(labels.progressLabel)}:</strong> <span class="num">${escapeDraftPreviewHtml(progressText)}</span> (${escapeDraftPreviewHtml(statusText)})</div>
    </div>
  </header>

${docsHtml}

  <footer class="footer">
    ${escapeDraftPreviewHtml(labels.footerDisclaimer)}
  </footer>
</main>
</body>
</html>`;
}

export function downloadWatermarkedDraftPreview(
  html: string,
  filename: string,
): void {
  const safeFilename = filename.endsWith('.html')
    ? filename
    : sanitizeDraftPreviewFilename(filename);
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeFilename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 10_000);
}

export function openWatermarkedDraftPreviewForPrint(
  html: string,
  fallbackFilename = 'ludy-draft-preview.html',
): boolean {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const win = window.open(url, '_blank', 'noopener,noreferrer');
  if (win) {
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 60_000);
  } else {
    const safeFilename = fallbackFilename.endsWith('.html')
      ? fallbackFilename
      : sanitizeDraftPreviewFilename(fallbackFilename);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.style.display = 'none';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 10_000);
  }
  return true;
}
