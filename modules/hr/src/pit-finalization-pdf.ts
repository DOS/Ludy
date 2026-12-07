// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Vietnamese 08/UQ-QTT-TNCN PIT Finalization Authorization PDF generator (#6742 Stage 13C).
// Reuses the Be Vietnam Pro font loader and pure PDF 1.7 writer from pdf/writer.ts + contract-pdf.ts.
import {
  sanitizeNoEmDash as sanitizeBaseNoEmDash,
  vnDate,
  wrapLines,
} from './contract-pdf.ts';
import { contractFonts, type FontSet } from './pdf/fonts.ts';
import { A4_HEIGHT, A4_WIDTH, PdfDocument, type Rgb, type TextStyle } from './pdf/writer.ts';

const sanitizeNoEmDash = (value: string): string =>
  sanitizeBaseNoEmDash(value).replace(/[\u2013\u2014]/gu, '-');

export interface PitAuthorizationDocument {
  itemId: string;
  taxYear: number;
  issuedOn: string;
  legalEntityName: string;
  legalEntityTaxCode: string | null;
  legalEntityAddress: string | null;
  employeeName: string;
  employeeCode: string;
  employeeTaxCode: string | null;
  employeeIdentityNumber: string | null;
  departmentName: string | null;
  jobTitle: string | null;
  hireDate: string | null;
  continuous12m: boolean;
  singleIncomeAttested: boolean;
  employeeNote: string | null;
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

export function pitAuthorizationRefNumber(itemId: string, taxYear: number): string {
  const suffix = itemId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase() || 'HR';
  return `08UQ-${taxYear}-${suffix}`;
}

export function pitAuthorizationPdfTitle(displayName: string, taxYear: number): string {
  return sanitizeNoEmDash(`08/UQ-QTT-TNCN ${taxYear} - ${displayName}`);
}

export function pitAuthorizationPdfFilename(
  displayName: string,
  taxYear: number,
  itemId: string,
): string {
  const suffix = itemId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'uq';
  return `08-uq-qtt-tncn-${taxYear}-${safeSlug(displayName, 'nhan-vien')}-${suffix}.pdf`;
}

class PitAuthWriter {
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

  signatureBlocks(
    employeeName: string,
    employerName: string,
    issuedOn: string,
    includeSignTags: boolean,
  ): void {
    this.gap(16);
    this.ensureSpace(165);
    const topY = this.y;
    const colWidth = (CONTENT_WIDTH - 24) / 2;
    const leftX = LEFT;
    const rightX = LEFT + colWidth + 24;

    const dateLine = sanitizeNoEmDash(`Ngày / Date: ${vnDate(issuedOn)}`);
    const dateW = this.fonts.measure(dateLine, 'regular', 8.5);
    this.page.text(leftX + Math.max(0, (colWidth - dateW) / 2), topY, dateLine, {
      weight: 'regular',
      size: 8.5,
      color: MUTED,
    });

    const drawCol = (
      x: number,
      heading: string,
      hint: string,
      signerLabel: string,
      sigTag: string | null,
      dateTag: string | null,
    ) => {
      const headW = this.fonts.measure(heading, 'bold', 9.5);
      this.page.text(x + Math.max(0, (colWidth - headW) / 2), topY - 15, heading, {
        weight: 'bold',
        size: 9.5,
        color: INK,
      });

      const hintW = this.fonts.measure(hint, 'regular', 8);
      this.page.text(x + Math.max(0, (colWidth - hintW) / 2), topY - 27, hint, {
        weight: 'regular',
        size: 8,
        color: MUTED,
      });

      this.page.rect(x + 8, topY - 100, colWidth - 16, 62, {
        fill: PANEL_FILL,
        stroke: RULE,
        lineWidth: 0.5,
        dash: [3, 3],
      });

      if (sigTag) {
        this.page.text(x + 16, topY - 64, sigTag, {
          weight: 'regular',
          size: 8,
          color: SIGN_TAG_COLOR,
        });
      }
      if (dateTag) {
        this.page.text(x + 16, topY - 84, dateTag, {
          weight: 'regular',
          size: 8,
          color: SIGN_TAG_COLOR,
        });
      }

      const cleanName = sanitizeNoEmDash(signerLabel);
      const nameLines = wrapLines(this.fonts, cleanName, 'bold', 9, colWidth - 8).slice(0, 2);
      for (let i = 0; i < nameLines.length; i++) {
        const line = nameLines[i] as string;
        const nameW = this.fonts.measure(line, 'bold', 9);
        this.page.text(x + Math.max(0, (colWidth - nameW) / 2), topY - 116 - i * 11, line, {
          weight: 'bold',
          size: 9,
          color: INK,
        });
      }
      return nameLines.length;
    };

    const leftLines = drawCol(
      leftX,
      'NGƯỜI ỦY QUYỀN',
      '(Ký, ghi rõ họ tên)',
      employeeName,
      includeSignTags ? '{{signature, r1}}' : null,
      includeSignTags ? '{{date, r1}}' : null,
    );
    const rightLines = drawCol(
      rightX,
      'ĐẠI DIỆN ĐƠN VỊ NHẬN ỦY QUYỀN',
      '(Ký, ghi rõ họ tên và đóng dấu)',
      employerName,
      includeSignTags ? '{{signature, r2}}' : null,
      includeSignTags ? '{{date, r2}}' : null,
    );

    const maxLines = Math.max(leftLines, rightLines, 1);
    this.y = topY - 132 - (maxLines - 1) * 11;
  }
}

export function renderPitAuthorizationPdf(
  doc: PitAuthorizationDocument,
  fonts: FontSet = contractFonts(),
): Uint8Array {
  const refNo = pitAuthorizationRefNumber(doc.itemId, doc.taxYear);
  const title = pitAuthorizationPdfTitle(doc.employeeName, doc.taxYear);
  const pdf = new PdfDocument(fonts, {
    title,
    author: sanitizeNoEmDash(doc.legalEntityName),
    subject: sanitizeNoEmDash(`${title} (${refNo})`),
  });
  const w = new PitAuthWriter(pdf, fonts);

  w.centered('CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM', { weight: 'bold', size: 11, color: INK }, 15);
  w.centered('Độc lập - Tự do - Hạnh phúc', { weight: 'bold', size: 10, color: INK }, 14);
  w.gap(2);
  w.rule(0.8);
  w.gap(4);

  w.centered('Mẫu số: 08/UQ-QTT-TNCN', { weight: 'bold', size: 9, color: MUTED }, 13);
  w.centered(
    '(Ban hành kèm theo Thông tư số 80/2021/TT-BTC ngày 29/9/2021 của Bộ trưởng Bộ Tài chính)',
    { weight: 'regular', size: 8.5, color: MUTED },
    12,
  );
  w.gap(4);
  w.centered('GIẤY ỦY QUYỀN QUYẾT TOÁN THUẾ THU NHẬP CÁ NHÂN', { weight: 'bold', size: 13, color: INK }, 17);
  w.centered(`Kỳ tính thuế năm ${doc.taxYear} / Tax Year ${doc.taxYear}`, { weight: 'bold', size: 10, color: INK }, 14);
  w.centered(`Số / Ref: ${refNo}`, { weight: 'bold', size: 9, color: MUTED }, 13);
  w.gap(8);

  w.sectionHeading('1. NGƯỜI ỦY QUYỀN / AUTHORIZING TAXPAYER');
  w.keyValue('Họ và tên / Full name:', doc.employeeName);
  w.keyValue('Mã nhân viên / Employee ID:', doc.employeeCode);
  w.keyValue('Mã số thuế cá nhân / Personal Tax Code:', doc.employeeTaxCode ?? 'Chưa cập nhật trên hồ sơ');
  w.keyValue('Số CCCD/CMND / National ID:', doc.employeeIdentityNumber ?? 'Chưa cập nhật trên hồ sơ');
  w.keyValue('Phòng ban / Department:', doc.departmentName ?? 'Theo hồ sơ nhân sự');
  w.keyValue('Chức danh / Job title:', doc.jobTitle ?? 'Nhân viên');
  if (doc.hireDate) {
    w.keyValue('Ngày bắt đầu làm việc / Start date:', vnDate(doc.hireDate));
  }

  w.sectionHeading('2. TỔ CHỨC ĐƯỢC ỦY QUYỀN / AUTHORIZED INCOME PAYER');
  w.keyValue('Tên đơn vị trả thu nhập / Organization:', doc.legalEntityName);
  if (doc.legalEntityTaxCode) {
    w.keyValue('Mã số thuế đơn vị / Tax code:', doc.legalEntityTaxCode);
  }
  if (doc.legalEntityAddress) {
    w.keyValue('Địa chỉ trụ sở / Address:', doc.legalEntityAddress);
  }

  w.sectionHeading('3. NỘI DUNG CAM KẾT VÀ ỦY QUYỀN / ATTESTATION & AUTHORIZATION');
  w.paragraph(
    `Tôi là người có thu nhập từ tiền lương, tiền công ký hợp đồng lao động từ 03 tháng trở lên tại ${doc.legalEntityName} và thực tế đang làm việc tại đơn vị vào thời điểm ủy quyền quyết toán thuế thu nhập cá nhân năm ${doc.taxYear}.`,
  );
  w.gap(4);
  w.paragraph(
    `[ ${doc.singleIncomeAttested ? 'X' : ' '} ] Tôi cam kết trong năm ${doc.taxYear} chỉ có thu nhập chịu thuế từ tiền lương, tiền công tại một nơi duy nhất là ${doc.legalEntityName} (hoặc có thu nhập vãng lai nơi khác bình quân tháng không quá 10 triệu đồng đã khấu trừ đủ 10% và không có yêu cầu quyết toán đối với phần thu nhập này).`,
  );
  w.gap(4);
  w.paragraph(
    `[ ${doc.continuous12m ? 'X' : ' '} ] Xác nhận thời gian làm việc liên tục / hợp đồng từ 03 tháng trở lên trong kỳ tính thuế năm ${doc.taxYear}.`,
  );
  w.gap(4);
  w.paragraph(
    `Đề nghị ${doc.legalEntityName} thay mặt tôi thực hiện quyết toán thuế thu nhập cá nhân năm ${doc.taxYear} với cơ quan thuế theo quy định của pháp luật. Tôi xin chịu trách nhiệm trước pháp luật về tính chính xác của các thông tin và cam kết nêu trên.`,
  );
  w.paragraph(
    `By signing this 08/UQ-QTT-TNCN form, I authorize ${doc.legalEntityName} to perform my annual PIT finalization for tax year ${doc.taxYear} under Circular 80/2021/TT-BTC.`,
    SUBTLE,
  );
  if (doc.employeeNote) {
    w.gap(4);
    w.keyValue('Ghi chú của nhân viên / Employee note:', doc.employeeNote);
  }

  w.signatureBlocks(
    doc.employeeName,
    doc.legalEntityName,
    doc.issuedOn,
    doc.includeSignTags ?? false,
  );

  return pdf.toBytes();
}
