// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic bilingual Vietnamese/English Employment & Income Verification Letter PDF generator (#6515 Stage 11C).
// Reuses the Be Vietnam Pro font loader and pure PDF 1.7 writer from pdf/writer.ts + contract-pdf.ts.
import type { HrEmploymentLetterKind } from '@ludy/kernel-contract';
import {
  sanitizeNoEmDash as sanitizeBaseNoEmDash,
  vnDate,
  vnMoney,
  wrapLines,
} from './contract-pdf.ts';
import { contractFonts, type FontSet } from './pdf/fonts.ts';
import { A4_HEIGHT, A4_WIDTH, PdfDocument, type Rgb, type TextStyle } from './pdf/writer.ts';

const sanitizeNoEmDash = (value: string): string =>
  sanitizeBaseNoEmDash(value).replace(/[\u2013\u2014]/gu, '-');

export interface EmploymentLetterDocument {
  requestId: string;
  letterKind: HrEmploymentLetterKind;
  includeSalary: boolean;
  issuedOn: string;
  purpose: string | null;
  legalEntityName: string;
  legalEntityTaxCode: string | null;
  legalEntityAddress: string | null;
  employeeName: string;
  employeeCode: string;
  departmentName: string | null;
  jobTitle: string | null;
  hireDate: string | null;
  contractTypeLabel: string;
  verifiedMonthlyGross: string | null;
  salarySourceLabel: string | null;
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
const SUBTLE: TextStyle = { weight: 'regular', size: 9, color: MUTED };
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

export function employmentLetterRefNumber(requestId: string): string {
  return `XN-${requestId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase() || 'HR'}`;
}

export function employmentLetterPdfTitle(displayName: string, letterKind: HrEmploymentLetterKind): string {
  const prefix =
    letterKind === 'income_verification'
      ? 'Giấy xác nhận thu nhập'
      : 'Giấy xác nhận công tác';
  return sanitizeNoEmDash(`${prefix} - ${displayName}`);
}

export function employmentLetterPdfFilename(
  displayName: string,
  letterKind: HrEmploymentLetterKind,
  requestId: string,
): string {
  const kindSlug = letterKind === 'income_verification' ? 'xac-nhan-thu-nhap' : 'xac-nhan-cong-tac';
  const suffix = requestId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'letter';
  return `${kindSlug}-${safeSlug(displayName, 'nhan-vien')}-${suffix}.pdf`;
}

class LetterWriter {
  private readonly pdf: PdfDocument;
  private readonly fonts: FontSet;
  private page;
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

  employerSignatureBlock(employerName: string, issuedOn: string, includeSignTags: boolean): void {
    this.gap(16);
    this.ensureSpace(160);
    const topY = this.y;
    const boxWidth = 230;
    const x = LEFT + CONTENT_WIDTH - boxWidth;

    const dateLine = sanitizeNoEmDash(`Ngày cấp / Issued on: ${vnDate(issuedOn)}`);
    const dateW = this.fonts.measure(dateLine, 'regular', 9);
    this.page.text(x + Math.max(0, (boxWidth - dateW) / 2), topY, dateLine, SUBTLE);

    const title = 'ĐẠI DIỆN ĐƠN VỊ XÁC NHẬN';
    const titleW = this.fonts.measure(title, 'bold', 10);
    this.page.text(x + Math.max(0, (boxWidth - titleW) / 2), topY - 15, title, BOLD);

    const hint = '(Authorized Signatory / Ký, ghi rõ họ tên và đóng dấu)';
    const hintW = this.fonts.measure(hint, 'regular', 8);
    this.page.text(x + Math.max(0, (boxWidth - hintW) / 2), topY - 28, hint, {
      weight: 'regular',
      size: 8,
      color: MUTED,
    });

    this.page.rect(x + 12, topY - 102, boxWidth - 24, 62, {
      fill: PANEL_FILL,
      stroke: RULE,
      lineWidth: 0.5,
      dash: [3, 3],
    });

    if (includeSignTags) {
      const tag = '{{signature, r1}}';
      const tagW = this.fonts.measure(tag, 'regular', 8);
      this.page.text(x + Math.max(14, (boxWidth - tagW) / 2), topY - 76, tag, {
        weight: 'regular',
        size: 8,
        color: SIGN_TAG_COLOR,
      });
    }

    const cleanName = sanitizeNoEmDash(employerName);
    const nameLines = wrapLines(this.fonts, cleanName, 'bold', 9.5, boxWidth - 8).slice(0, 2);
    for (let i = 0; i < nameLines.length; i++) {
      const line = nameLines[i] as string;
      const nameW = this.fonts.measure(line, 'bold', 9.5);
      this.page.text(x + Math.max(0, (boxWidth - nameW) / 2), topY - 118 - i * 11, line, {
        weight: 'bold',
        size: 9.5,
        color: INK,
      });
    }

    this.y = topY - 134 - Math.max(0, nameLines.length - 1) * 11;
  }
}

export function renderEmploymentLetterPdf(
  doc: EmploymentLetterDocument,
  fonts: FontSet = contractFonts(),
): Uint8Array {
  const refNo = employmentLetterRefNumber(doc.requestId);
  const title = employmentLetterPdfTitle(doc.employeeName, doc.letterKind);
  const pdf = new PdfDocument(fonts, {
    title,
    author: sanitizeNoEmDash(doc.legalEntityName),
    subject: sanitizeNoEmDash(`${title} (${refNo})`),
  });
  const w = new LetterWriter(pdf, fonts);

  w.centered('CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM', { weight: 'bold', size: 11, color: INK }, 15);
  w.centered('Độc lập - Tự do - Hạnh phúc', { weight: 'bold', size: 10, color: INK }, 14);
  w.gap(2);
  w.rule(0.8);
  w.gap(6);

  if (doc.letterKind === 'income_verification') {
    w.centered('GIẤY XÁC NHẬN THU NHẬP', { weight: 'bold', size: 14, color: INK }, 18);
    w.centered('INCOME VERIFICATION LETTER', { weight: 'bold', size: 10, color: MUTED }, 14);
  } else {
    w.centered('GIẤY XÁC NHẬN CÔNG TÁC', { weight: 'bold', size: 14, color: INK }, 18);
    w.centered('EMPLOYMENT VERIFICATION LETTER', { weight: 'bold', size: 10, color: MUTED }, 14);
  }
  w.centered(`Số / Ref: ${refNo}`, { weight: 'bold', size: 9.5, color: MUTED }, 14);
  w.gap(8);

  w.sectionHeading('1. THÔNG TIN ĐƠN VỊ XÁC NHẬN / EMPLOYER INFORMATION');
  w.keyValue('Đơn vị / Organization:', doc.legalEntityName);
  if (doc.legalEntityTaxCode) {
    w.keyValue('Mã số thuế / Tax code:', doc.legalEntityTaxCode);
  }
  if (doc.legalEntityAddress) {
    w.keyValue('Địa chỉ trụ sở / Address:', doc.legalEntityAddress);
  }

  w.sectionHeading('2. THÔNG TIN NHÂN SỰ XÁC NHẬN / EMPLOYEE VERIFICATION');
  w.keyValue('Họ và tên / Full name:', doc.employeeName);
  w.keyValue('Mã nhân viên / Employee ID:', doc.employeeCode);
  w.keyValue('Phòng ban / Department:', doc.departmentName ?? 'Chưa phân phòng ban / Unassigned');
  w.keyValue('Chức danh / Job title:', doc.jobTitle ?? 'Nhân viên / Staff');
  w.keyValue(
    'Ngày vào làm / Start date:',
    doc.hireDate ? vnDate(doc.hireDate) : 'Theo hồ sơ nhân sự hiện hành',
  );
  w.keyValue('Loại hợp đồng / Contract type:', doc.contractTypeLabel);

  if (doc.letterKind === 'income_verification') {
    w.sectionHeading('3. THÔNG TIN THU NHẬP ĐƯỢC XÁC NHẬN / VERIFIED INCOME');
    if (doc.includeSalary && doc.verifiedMonthlyGross !== null) {
      w.keyValue(
        'Thu nhập gộp hàng tháng / Monthly gross income:',
        `${vnMoney(doc.verifiedMonthlyGross)} VND/tháng`,
      );
      if (doc.salarySourceLabel) {
        w.paragraph(`Căn cứ xác nhận / Basis: ${doc.salarySourceLabel}`, SUBTLE, 0);
      }
    } else {
      w.paragraph(
        'Nhân sự hiện đang làm việc toàn thời gian và nhận lương định kỳ qua doanh nghiệp theo hợp đồng lao động (mức thu nhập chi tiết được ẩn theo yêu cầu bảo mật cá nhân).',
      );
      w.paragraph(
        'The employee is currently employed and receives regular payroll compensation (exact salary figure omitted upon privacy selection).',
        SUBTLE,
      );
    }
  }

  w.sectionHeading(
    doc.letterKind === 'income_verification'
      ? '4. MỤC ĐÍCH VÀ HIỆU LỰC XÁC NHẬN / PURPOSE & VALIDITY'
      : '3. MỤC ĐÍCH VÀ HIỆU LỰC XÁC NHẬN / PURPOSE & VALIDITY',
  );
  if (doc.purpose) {
    w.keyValue('Mục đích sử dụng / Purpose:', doc.purpose);
  }
  w.paragraph(
    `Đơn vị xác nhận ông/bà ${doc.employeeName} hiện đang công tác tại ${doc.legalEntityName} với các thông tin nêu trên là đúng sự thật tại thời điểm cấp giấy xác nhận.`,
  );
  w.paragraph(
    `This letter confirms that ${doc.employeeName} is employed at ${doc.legalEntityName} as stated above as of ${vnDate(doc.issuedOn)}.`,
    SUBTLE,
  );

  w.employerSignatureBlock(doc.legalEntityName, doc.issuedOn, doc.includeSignTags ?? false);

  return pdf.toBytes();
}
