// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Vietnamese Offboarding & Termination Handover Minutes PDF generator (#5425 Stage 8D).
// Reuses the Be Vietnam Pro font loader and pure PDF 1.7 writer from contract-pdf.
import {
  sanitizeNoEmDash as sanitizeBaseNoEmDash,
  vnDate,
  vnMoney,
  wrapLines,
} from './contract-pdf.ts';
import { contractFonts, type FontSet } from './pdf/fonts.ts';
import { A4_HEIGHT, A4_WIDTH, PdfDocument, type PdfPage, type Rgb, type TextStyle } from './pdf/writer.ts';

const sanitizeNoEmDash = (value: string): string =>
  sanitizeBaseNoEmDash(value).replace(/[\u2013\u2014]/gu, '-');

export interface OffboardingMinutesTaskItem {
  title: string;
  categoryLabel: string;
  statusLabel: string;
  settlementAmount: string | null;
  note: string | null;
}

export interface OffboardingMinutesAssetItem {
  assetCode: string;
  assetName: string;
  statusLabel: string;
  returnedOn: string | null;
}

export interface OffboardingMinutesDocument {
  legalEntityName: string;
  legalEntityTaxCode: string | null;
  employeeName: string;
  employeeCode: string;
  jobTitle: string | null;
  departmentName: string | null;
  hireDate: string | null;
  endedOn: string;
  workspaceAccessRevoked: boolean;
  unusedLeaveDays: string;
  estimatedLeavePayoutAmount: string;
  severanceAmount: string;
  totalEstimatedSettlementAmount: string;
  assets: readonly OffboardingMinutesAssetItem[];
  tasks: readonly OffboardingMinutesTaskItem[];
  includeSignTags?: boolean;
}

const LEFT = 48;
const RIGHT = 48;
const TOP = A4_HEIGHT - 48;
const BOTTOM = 58;
const CONTENT_WIDTH = A4_WIDTH - LEFT - RIGHT;
const INK: Rgb = [0.09, 0.1, 0.12];
const MUTED: Rgb = [0.38, 0.41, 0.46];
const RULE: Rgb = [0.76, 0.78, 0.82];
const PANEL_FILL: Rgb = [0.97, 0.98, 0.99];
const SIGN_TAG_COLOR: Rgb = [0.97, 0.98, 0.99];

const BODY: TextStyle = { weight: 'regular', size: 10, color: INK };
const BOLD: TextStyle = { weight: 'bold', size: 10, color: INK };
const SECTION: TextStyle = { weight: 'bold', size: 11, color: INK };

const safeSlug = (raw: string, fallback: string): string => {
  const ascii = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/đ/gu, 'd')
    .replace(/Đ/gu, 'D')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean)
    .join('-');
  return ascii.length > 0 ? ascii.slice(0, 40) : fallback;
};

export function offboardingPdfTitle(displayName: string, endedOn: string): string {
  return sanitizeNoEmDash(`Biên bản bàn giao nghỉ việc - ${displayName} (${endedOn})`);
}

export function offboardingPdfFilename(displayName: string, endedOn: string): string {
  return `bien-ban-nghi-viec-${safeSlug(displayName, 'nhan-vien')}-${safeSlug(endedOn, 'ngay')}.pdf`;
}

class OffboardingWriter {
  private readonly pdf: PdfDocument;
  private readonly fonts: FontSet;
  private page: PdfPage;
  private y: number;

  constructor(pdf: PdfDocument, fonts: FontSet) {
    this.pdf = pdf;
    this.fonts = fonts;
    this.page = pdf.addPage();
    this.y = TOP;
  }

  ensureSpace(height: number): void {
    if (this.y - height < BOTTOM) {
      this.page = this.pdf.addPage();
      this.y = TOP;
    }
  }

  centered(text: string, style: TextStyle, lineHeight = style.size + 4): void {
    const cleanText = sanitizeNoEmDash(text);
    const lines = wrapLines(this.fonts, cleanText, style.weight, style.size, CONTENT_WIDTH);
    for (const line of lines) {
      this.ensureSpace(lineHeight);
      const width = this.fonts.measure(line, style.weight, style.size);
      const x = LEFT + Math.max(0, (CONTENT_WIDTH - width) / 2);
      this.page.text(x, this.y, line, style);
      this.y -= lineHeight;
    }
  }

  paragraph(text: string, style: TextStyle = BODY, indent = 0, lineHeight = 14.5): void {
    const cleanText = sanitizeNoEmDash(text);
    const lines = wrapLines(this.fonts, cleanText, style.weight, style.size, CONTENT_WIDTH - indent);
    for (const line of lines) {
      this.ensureSpace(lineHeight);
      this.page.text(LEFT + indent, this.y, line, style);
      this.y -= lineHeight;
    }
  }

  keyValue(label: string, value: string): void {
    const cleanLabel = sanitizeNoEmDash(label);
    const cleanValue = sanitizeNoEmDash(value);
    const labelWidth = this.fonts.measure(cleanLabel + ' ', 'bold', BODY.size);
    if (labelWidth < 210) {
      const valueWidth = CONTENT_WIDTH - labelWidth - 8;
      const lines = wrapLines(this.fonts, cleanValue, 'regular', BODY.size, valueWidth);
      this.ensureSpace(lines.length * 14.5);
      this.page.text(LEFT, this.y, cleanLabel, BOLD);
      lines.forEach((line, idx) => {
        this.page.text(LEFT + labelWidth + 4, this.y - idx * 14.5, line, BODY);
      });
      this.y -= Math.max(1, lines.length) * 14.5;
      return;
    }
    this.paragraph(`${cleanLabel} ${cleanValue}`, BODY, 0);
  }

  gap(points: number): void {
    this.y -= points;
  }

  rule(width = 0.6): void {
    this.ensureSpace(10);
    this.page.line(LEFT, this.y, LEFT + CONTENT_WIDTH, this.y, { width, color: RULE });
    this.y -= 10;
  }

  sectionHeading(text: string): void {
    this.gap(6);
    this.ensureSpace(22);
    this.page.text(LEFT, this.y, sanitizeNoEmDash(text), SECTION);
    this.y -= 16;
  }

  signatureColumns(employerName: string, employeeName: string, includeSignTags: boolean): void {
    this.gap(12);
    this.ensureSpace(156);
    const topY = this.y;
    const colWidth = 225;
    const leftX = LEFT;
    const rightX = LEFT + CONTENT_WIDTH - colWidth;

    const drawHeader = (x: number, title: string, hint: string, name: string, tag: string | null): number => {
      const tWidth = this.fonts.measure(title, 'bold', 10);
      this.page.text(x + Math.max(0, (colWidth - tWidth) / 2), topY, title, BOLD);
      const hWidth = this.fonts.measure(hint, 'regular', 8.5);
      this.page.text(x + Math.max(0, (colWidth - hWidth) / 2), topY - 13, hint, {
        weight: 'regular',
        size: 8.5,
        color: MUTED,
      });

      this.page.rect(x + 12, topY - 88, colWidth - 24, 62, {
        fill: PANEL_FILL,
        stroke: RULE,
        lineWidth: 0.5,
        dash: [3, 3],
      });
      if (tag) {
        const tagW = this.fonts.measure(tag, 'regular', 8);
        this.page.text(x + Math.max(14, (colWidth - tagW) / 2), topY - 62, tag, {
          weight: 'regular',
          size: 8,
          color: SIGN_TAG_COLOR,
        });
      }
      const cleanName = sanitizeNoEmDash(name);
      const nameLines = wrapLines(this.fonts, cleanName, 'bold', 9.5, colWidth - 8).slice(0, 2);
      for (let i = 0; i < nameLines.length; i++) {
        const line = nameLines[i] as string;
        const nameW = this.fonts.measure(line, 'bold', 9.5);
        this.page.text(x + Math.max(0, (colWidth - nameW) / 2), topY - 104 - i * 11, line, {
          weight: 'bold',
          size: 9.5,
          color: INK,
        });
      }
      return nameLines.length;
    };

    const leftLines = drawHeader(
      leftX,
      'ĐẠI DIỆN ĐƠN VỊ (BÊN A)',
      '(Ký, ghi rõ họ tên và đóng dấu)',
      employerName,
      includeSignTags ? '{{signature, r1}}' : null,
    );
    const rightLines = drawHeader(
      rightX,
      'NGƯỜI LAO ĐỘNG (BÊN B)',
      '(Ký, ghi rõ họ tên)',
      employeeName,
      includeSignTags ? '{{signature, r2}}' : null,
    );
    const maxLines = Math.max(leftLines, rightLines, 1);
    this.y = topY - 122 - (maxLines - 1) * 11;
  }
}

export function renderOffboardingMinutesPdf(
  doc: OffboardingMinutesDocument,
  fonts: FontSet = contractFonts(),
): Uint8Array {
  const title = offboardingPdfTitle(doc.employeeName, doc.endedOn);
  const pdf = new PdfDocument(fonts, {
    title,
    author: sanitizeNoEmDash(doc.legalEntityName),
    subject: sanitizeNoEmDash(`Biên bản bàn giao và chấm dứt HĐLĐ - ${doc.employeeName}`),
  });
  const w = new OffboardingWriter(pdf, fonts);

  w.centered('CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM', { weight: 'bold', size: 11, color: INK }, 15);
  w.centered('Độc lập - Tự do - Hạnh phúc', { weight: 'bold', size: 10, color: INK }, 14);
  w.gap(2);
  w.rule(0.8);
  w.gap(6);
  w.centered('BIÊN BẢN BÀN GIAO VÀ CHẤM DỨT HỢP ĐỒNG LAO ĐỘNG', { weight: 'bold', size: 13, color: INK }, 18);
  w.centered(`Ngày chấm dứt: ${vnDate(doc.endedOn)}`, { weight: 'regular', size: 9.5, color: MUTED }, 14);
  w.gap(6);

  w.paragraph('- Căn cứ Bộ luật Lao động năm 2019 (Điều 46, Điều 48 và Điều 113 về trách nhiệm khi chấm dứt hợp đồng lao động);');
  w.paragraph('- Căn cứ hồ sơ nhân sự, tài sản bàn giao và đối chiếu công nợ, phép năm tại đơn vị.');

  w.sectionHeading('I. THÔNG TIN CÁC BÊN');
  w.keyValue('Đơn vị sử dụng lao động:', doc.legalEntityName);
  if (doc.legalEntityTaxCode) {
    w.keyValue('Mã số thuế:', doc.legalEntityTaxCode);
  }
  w.keyValue('Người lao động:', `${doc.employeeName} (Mã NV: ${doc.employeeCode})`);
  if (doc.departmentName) {
    w.keyValue('Phòng ban:', doc.departmentName);
  }
  if (doc.jobTitle) {
    w.keyValue('Chức danh:', doc.jobTitle);
  }
  if (doc.hireDate) {
    w.keyValue('Ngày bắt đầu làm việc:', vnDate(doc.hireDate));
  }
  w.keyValue('Ngày làm việc cuối cùng:', vnDate(doc.endedOn));
  w.keyValue(
    'Tài khoản không gian làm việc:',
    doc.workspaceAccessRevoked ? 'Đã thu hồi liên kết truy cập' : 'Cần thu hồi liên kết truy cập khi hoàn tất',
  );

  w.sectionHeading('II. TÀI SẢN CÔNG TY BÀN GIAO (GIAI ĐOẠN 6C)');
  if (doc.assets.length === 0) {
    w.paragraph('Không ghi nhận tài sản thiết bị đang cấp phát cho người lao động.', BODY, 6);
  } else {
    doc.assets.forEach((asset, idx) => {
      const returnedPart = asset.returnedOn ? ` - Ngày trả: ${vnDate(asset.returnedOn)}` : '';
      w.paragraph(
        `${idx + 1}. [${asset.assetCode}] ${asset.assetName}: ${asset.statusLabel}${returnedPart}`,
        BODY,
        6,
      );
    });
  }

  w.sectionHeading('III. DANH MỤC CÔNG VIỆC BÀN GIAO (CHECKLIST)');
  if (doc.tasks.length === 0) {
    w.paragraph('Chưa khởi tạo hạng mục checklist bàn giao chi tiết.', BODY, 6);
  } else {
    doc.tasks.forEach((task, idx) => {
      const amountPart = task.settlementAmount ? ` | Số tiền: ${vnMoney(task.settlementAmount)} đồng` : '';
      const notePart = task.note ? ` (${task.note})` : '';
      w.paragraph(
        `${idx + 1}. [${task.categoryLabel}] ${task.title} - Trạng thái: ${task.statusLabel}${amountPart}${notePart}`,
        BODY,
        6,
      );
    });
  }

  w.sectionHeading('IV. ĐỐI CHIẾU THANH TOÁN TẠM TÍNH (DO NHÂN SỰ DUYỆT CHI)');
  w.keyValue('Số ngày phép năm chưa nghỉ:', `${doc.unusedLeaveDays} ngày`);
  w.keyValue('Tiền thanh toán phép năm dự kiến:', `${vnMoney(doc.estimatedLeavePayoutAmount)} đồng`);
  w.keyValue('Trợ cấp thôi việc dự kiến (Điều 46):', `${vnMoney(doc.severanceAmount)} đồng`);
  w.keyValue('Tổng khoản thanh toán dự kiến:', `${vnMoney(doc.totalEstimatedSettlementAmount)} đồng`);
  w.gap(4);
  w.paragraph(
    'Hai bên xác nhận các nội dung bàn giao tài sản, tài khoản truy cập và số liệu đối chiếu nêu trên là đúng thực tế. Các khoản chi trả cuối cùng được thực hiện theo quy trình phê duyệt bảng lương hoặc phiếu chi của đơn vị.',
  );

  w.signatureColumns(doc.legalEntityName, doc.employeeName, doc.includeSignTags ?? true);

  return pdf.toBytes();
}
