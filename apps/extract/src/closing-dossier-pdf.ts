// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Vietnamese monthly closing PDF dossier renderer ("Báo cáo khóa kỳ tháng", #13401).
// Runs inside crove-extract with zero network egress, using bundled OFL Be Vietnam Pro fonts via PdfFontContext.
// Uses updateMetadata: false, a fixed CreationDate/ModificationDate derived from periodTo, and deterministic
// trailer ID derived from payloadSha256 so repeated renders produce a byte-identical SHA-256 checksum.
import { createHash } from 'node:crypto';
import { PDFDocument, PDFHexString, PDFName, PageSizes, rgb, type PDFPage } from 'pdf-lib';
import {
  EXTRACT_LIMITS,
  zClosingDossierPdfInput,
  type ClosingDossierPdfInput,
  type ClosingDossierPdfResult,
} from '@ludy/extract-contract';
import { PdfFontContext } from './fonts.ts';

export class ClosingDossierPdfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClosingDossierPdfError';
  }
}

const A4_WIDTH = PageSizes.A4[0];
const A4_HEIGHT = PageSizes.A4[1];
const MARGIN_X = 48;
const MARGIN_TOP = 50;
const MARGIN_BOTTOM = 48;
const CONTENT_WIDTH = A4_WIDTH - MARGIN_X * 2;

const COLOR_TEXT = rgb(0.09, 0.11, 0.14);
const COLOR_MUTED = rgb(0.36, 0.4, 0.46);
const COLOR_BORDER = rgb(0.78, 0.81, 0.85);
const COLOR_ACCENT = rgb(0.11, 0.28, 0.49);

function riskBandLabelVi(band: string): string {
  switch (band) {
    case 'low_risk':
      return 'Rủi ro thấp';
    case 'needs_review':
      return 'Cần rà soát';
    case 'high_risk':
      return 'Rủi ro cao';
    case 'no_data':
      return 'Chưa có dữ liệu';
    default:
      return band;
  }
}

function fixedDateFromIso(isoDate: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) throw new ClosingDossierPdfError('Ngày kết thúc kỳ báo cáo không hợp lệ');
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    throw new ClosingDossierPdfError('Ngày kết thúc kỳ báo cáo không tồn tại trên lịch');
  }
  return date;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function renderClosingDossierPdfData(input: ClosingDossierPdfInput): Promise<ClosingDossierPdfResult> {
  const pdfDoc = await PDFDocument.create({ updateMetadata: false });
  const fixedDate = fixedDateFromIso(input.periodTo);

  pdfDoc.setTitle(`Báo cáo khóa kỳ tháng ${input.period}`);
  pdfDoc.setAuthor('Ludy');
  pdfDoc.setCreator('Ludy');
  pdfDoc.setProducer('Ludy');
  pdfDoc.setSubject(`Hồ sơ khóa sổ kế toán kỳ ${input.period}`);
  pdfDoc.setCreationDate(fixedDate);
  pdfDoc.setModificationDate(fixedDate);

  // Deterministic PDF trailer /ID derived strictly from canonical payload SHA-256.
  const idHex = input.payloadSha256.slice(0, 32).toUpperCase();
  pdfDoc.context.trailerInfo.ID = pdfDoc.context.obj([
    PDFHexString.of(idHex),
    PDFHexString.of(idHex),
  ]);
  pdfDoc.catalog.set(PDFName.of('Lang'), PDFHexString.fromText('vi-VN'));

  const fonts = await PdfFontContext.create(pdfDoc);
  await fonts.preloadWeight('regular');
  await fonts.preloadWeight('bold');

  const pages: PDFPage[] = [];
  let page = pdfDoc.addPage([A4_WIDTH, A4_HEIGHT]);
  pages.push(page);
  let y = A4_HEIGHT - MARGIN_TOP;

  const ensureSpace = (neededPt: number): void => {
    if (y - neededPt < MARGIN_BOTTOM) {
      page = pdfDoc.addPage([A4_WIDTH, A4_HEIGHT]);
      pages.push(page);
      y = A4_HEIGHT - MARGIN_TOP;
    }
  };

  const drawRule = (gapTop = 4, gapBottom = 10): void => {
    y -= gapTop;
    ensureSpace(gapBottom + 2);
    page.drawLine({
      start: { x: MARGIN_X, y },
      end: { x: A4_WIDTH - MARGIN_X, y },
      thickness: 0.75,
      color: COLOR_BORDER,
    });
    y -= gapBottom;
  };

  const writeWrapped = async (
    text: string,
    opts: { weight?: 'regular' | 'bold'; sizePt?: number; color?: typeof COLOR_TEXT; lineHeight?: number; indentX?: number } = {},
  ): Promise<void> => {
    const weight = opts.weight ?? 'regular';
    const sizePt = opts.sizePt ?? 9.5;
    const color = opts.color ?? COLOR_TEXT;
    const lineHeight = opts.lineHeight ?? sizePt * 1.42;
    const indentX = opts.indentX ?? 0;
    const lines = await fonts.wrapLines(text, weight, sizePt, CONTENT_WIDTH - indentX);
    for (const line of lines) {
      ensureSpace(lineHeight + 2);
      if (line.length > 0) {
        await fonts.drawText(page, line, {
          weight,
          sizePt,
          color,
          x: MARGIN_X + indentX,
          y: y - sizePt,
        });
      }
      y -= lineHeight;
    }
  };

  const writeSectionTitle = async (title: string): Promise<void> => {
    ensureSpace(28);
    y -= 6;
    await writeWrapped(title, { weight: 'bold', sizePt: 11, color: COLOR_ACCENT, lineHeight: 16 });
    drawRule(2, 6);
  };

  // Header
  await writeWrapped('BÁO CÁO KHÓA KỲ THÁNG', { weight: 'bold', sizePt: 16, color: COLOR_ACCENT, lineHeight: 22 });
  await writeWrapped(`Kỳ kế toán: ${input.period} (${input.periodFrom} đến ${input.periodTo})`, {
    weight: 'bold',
    sizePt: 10.5,
    color: COLOR_TEXT,
    lineHeight: 15,
  });
  await writeWrapped(`Trạng thái: Đã khóa sổ đến hết ngày ${input.lockedThrough}`, {
    weight: 'regular',
    sizePt: 9.5,
    color: COLOR_MUTED,
    lineHeight: 14,
  });
  drawRule(6, 10);

  // 1. Metadata
  await writeSectionTitle('1. Thông tin pháp nhân và kỳ khóa sổ');
  await writeWrapped(`Đơn vị: ${input.legalEntityName} (${input.orgSlug})`, { sizePt: 9.5 });
  await writeWrapped(`Mã số thuế: ${input.legalEntityTaxCode ?? 'Chưa cập nhật'}`, { sizePt: 9.5 });
  await writeWrapped(`Kỳ báo cáo: ${input.period} | Khóa sổ đến: ${input.lockedThrough}`, { sizePt: 9.5 });

  // 2. Cross-audit status
  await writeSectionTitle('2. Trạng thái đối chiếu thuế tự động');
  await writeWrapped(
    `Điểm rủi ro: ${input.crossAudit.riskBand === 'no_data' ? '--' : input.crossAudit.score}/100 | Phân loại: ${riskBandLabelVi(input.crossAudit.riskBand)}`,
    { weight: 'bold', sizePt: 9.5 },
  );
  await writeWrapped(
    `Cảnh báo chặn: ${input.crossAudit.hardBlockers} | Mức cao: ${input.crossAudit.highCount} | Mức trung bình: ${input.crossAudit.mediumCount} | Mức thấp: ${input.crossAudit.lowCount}`,
    { sizePt: 9.5 },
  );

  // 3. Resolved / accepted findings
  await writeSectionTitle(`3. Phát hiện đã giải trình / chấp nhận (${input.findings.length})`);
  if (input.findings.length === 0) {
    const totalAuditFindings =
      input.crossAudit.hardBlockers +
      input.crossAudit.highCount +
      input.crossAudit.mediumCount +
      input.crossAudit.lowCount;
    const emptyFindingsText =
      input.crossAudit.hardBlockers > 0
        ? 'Chưa có giải trình hợp lệ (còn cảnh báo chặn chưa được xử lý hoặc đã mở lại).'
        : totalAuditFindings > 0
          ? 'Chưa có giải trình hợp lệ được ghi nhận cho các phát hiện đối chiếu trong kỳ này.'
          : 'Không có phát hiện nào cần giải trình trong kỳ này.';
    await writeWrapped(emptyFindingsText, { color: COLOR_MUTED, sizePt: 9.5 });
  } else {
    for (const f of input.findings) {
      await writeWrapped(
        `- [${f.findingCode}] (${f.disposition}, v${f.version}) ${f.findingKey}: ${f.explanation}`,
        { sizePt: 9, indentX: 6 },
      );
    }
  }

  // 4. Tax submission receipts
  await writeSectionTitle(`4. Biên nhận nộp tờ khai thuế (${input.receipts.length})`);
  if (input.receipts.length === 0) {
    await writeWrapped('Chưa có biên nhận nộp tờ khai nào được lưu trong kỳ này.', { color: COLOR_MUTED, sizePt: 9.5 });
  } else {
    for (const r of input.receipts) {
      await writeWrapped(
        `- ${r.returnKind} (${r.period}) | Số biên nhận: ${r.receiptNumber ?? 'Không có'} | Ngày nộp: ${r.submittedOn ?? 'Không rõ'}`,
        { sizePt: 9, indentX: 6 },
      );
      await writeWrapped(`SHA-256: ${r.fileSha256}`, { sizePt: 8, color: COLOR_MUTED, indentX: 16, lineHeight: 11 });
    }
  }

  // 5. Archive hashes
  await writeSectionTitle('5. Mã băm toàn vẹn lưu trữ (SHA-256)');
  await writeWrapped(`Mã băm dữ liệu báo cáo: ${input.payloadSha256}`, { sizePt: 8.5, lineHeight: 12 });
  for (const h of input.archiveHashes) {
    await writeWrapped(`- ${h.label}: ${h.sha256}`, { sizePt: 8.5, indentX: 6, lineHeight: 12 });
  }

  // Footer with deterministic page numbering
  const totalPages = pages.length;
  if (totalPages > 100) {
    throw new ClosingDossierPdfError('Báo cáo khóa kỳ vượt quá giới hạn 100 trang PDF');
  }
  for (let i = 0; i < totalPages; i += 1) {
    const p = pages[i]!;
    const footerText = `Ludy | Báo cáo khóa kỳ ${input.period} | Trang ${i + 1}/${totalPages}`;
    await fonts.drawText(p, footerText, {
      weight: 'regular',
      sizePt: 8,
      color: COLOR_MUTED,
      x: MARGIN_X,
      y: 26,
    });
  }

  const pdfBytes = await pdfDoc.save({ useObjectStreams: false, updateFieldAppearances: false });
  if (pdfBytes.byteLength > EXTRACT_LIMITS.maxClosingDossierPdfBytes) {
    throw new ClosingDossierPdfError('Tệp PDF báo cáo khóa kỳ vượt quá giới hạn dung lượng cho phép');
  }

  return {
    ok: true,
    kind: 'closing_dossier_pdf',
    pdfBase64: Buffer.from(pdfBytes).toString('base64'),
    sha256: sha256Hex(pdfBytes),
    pageCount: totalPages,
    bytes: pdfBytes.byteLength,
  };
}

export async function renderClosingDossierPdf(rawBytes: Uint8Array): Promise<ClosingDossierPdfResult> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes));
  } catch {
    throw new ClosingDossierPdfError('Dữ liệu đầu vào báo cáo khóa kỳ không phải JSON hợp lệ');
  }
  const parsed = zClosingDossierPdfInput.safeParse(parsedJson);
  if (!parsed.success) {
    throw new ClosingDossierPdfError('Dữ liệu đầu vào báo cáo khóa kỳ không hợp lệ');
  }
  return renderClosingDossierPdfData(parsed.data);
}
