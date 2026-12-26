// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Offer Letter PDF generator (#5383 Stage 7F; Global parity #13063 Stage 46 S46-1).
// Pure function of its input: computes total monthly compensation strictly via decimal.js (`money()` from @ludy/l10n-vn),
// renders zero em dashes, supports Vietnam (`vn`) and Global (`global`) layouts/currencies, and includes optional
// invisible Ludy eSign tags (`{{signature, r1}}` / `{{signature, r2}}`).
import type { HrContractType, LocalizationPack } from '@ludy/kernel-contract';
import { PAYROLL_CURRENCY_MINOR_UNITS, formatPayrollAmount, money } from '@ludy/l10n-vn';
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

export interface JobOfferPdfDocument {
  offerNumber: string;
  legalEntityName: string;
  legalEntityTaxCode: string | null;
  legalEntityAddress: string | null;
  candidateName: string;
  candidateEmail: string | null;
  candidatePhone: string | null;
  jobTitle: string;
  departmentName: string | null;
  workLocation: string | null;
  contractType: HrContractType;
  offeredBaseWage: string;
  allowancesWage: string;
  probationWage: string | null;
  probationMonths: number | null;
  startOn: string;
  expiresOn: string | null;
  notes: string | null;
  includeSignTags?: boolean;
  localizationPack?: LocalizationPack;
  baseCurrency?: string;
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

export function computeOfferTotalCompensation(offeredBaseWage: string, allowancesWage = '0'): string {
  const total = money(offeredBaseWage).plus(money(allowancesWage));
  return total.isInteger() ? total.toFixed(0) : total.toFixed(2);
}

export function jobOfferPdfTitle(
  candidateName: string,
  offerNumber: string,
  localizationPack: LocalizationPack = 'vn',
): string {
  if (localizationPack === 'global') {
    return sanitizeNoEmDash(`Offer Letter ${offerNumber} - ${candidateName}`);
  }
  return sanitizeNoEmDash(`Thư mời nhận việc ${offerNumber} - ${candidateName}`);
}

export function jobOfferPdfFilename(
  candidateName: string,
  offerNumber: string,
  localizationPack: LocalizationPack = 'vn',
): string {
  if (localizationPack === 'global') {
    return `offer-letter-${safeSlug(candidateName, 'candidate')}-${safeSlug(offerNumber, 'offer')}.pdf`;
  }
  return `thu-moi-nhan-viec-${safeSlug(candidateName, 'ung-vien')}-${safeSlug(offerNumber, 'offer')}.pdf`;
}

function formatGlobalOfferMoney(raw: string, currency: string): string {
  const code = currency.trim().toUpperCase() || 'USD';
  const minorUnits = PAYROLL_CURRENCY_MINOR_UNITS[code] ?? 2;
  const parsed = money(raw);
  const negative = parsed.isNegative();
  const absFormatted = formatPayrollAmount(parsed.abs(), minorUnits);
  const formatted =
    absFormatted === '0' && minorUnits > 0 ? `0.${'0'.repeat(minorUnits)}` : absFormatted;
  const [intPart = '0', fracPart] = formatted.split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const sign = negative ? '-' : '';
  const numText = fracPart !== undefined ? `${sign}${grouped}.${fracPart}` : `${sign}${grouped}`;
  return `${code} ${numText}`;
}

function contractTypeLabelVi(contractType: HrContractType): string {
  if (contractType === 'indefinite') return 'Hợp đồng lao động không xác định thời hạn';
  if (contractType === 'fixed_term') return 'Hợp đồng lao động xác định thời hạn';
  return 'Thỏa thuận làm việc / cộng tác';
}

function contractTypeLabelEn(contractType: HrContractType): string {
  if (contractType === 'indefinite') return 'Indefinite-term employment';
  if (contractType === 'fixed_term') return 'Fixed-term employment';
  return 'Employment / contractor engagement';
}

class OfferWriter {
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
    if (labelWidth < 195) {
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

  signatureColumns(
    employerName: string,
    candidateName: string,
    includeSignTags: boolean,
    localizationPack: LocalizationPack = 'vn',
  ): void {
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

    const isGlobal = localizationPack === 'global';
    const leftLines = drawHeader(
      leftX,
      isGlobal ? 'EMPLOYER REPRESENTATIVE' : 'ĐẠI DIỆN ĐƠN VỊ TUYỂN DỤNG',
      isGlobal ? '(Authorized signature and full name)' : '(Ký, ghi rõ họ tên và đóng dấu)',
      employerName,
      includeSignTags ? '{{signature, r1}}' : null,
    );
    const rightLines = drawHeader(
      rightX,
      isGlobal ? 'CANDIDATE ACCEPTANCE' : 'ỨNG VIÊN XÁC NHẬN',
      isGlobal ? '(Signature and full name)' : '(Ký, ghi rõ họ tên)',
      candidateName,
      includeSignTags ? '{{signature, r2}}' : null,
    );
    const maxLines = Math.max(leftLines, rightLines, 1);
    this.y = topY - 122 - (maxLines - 1) * 11;
  }
}

function renderGlobalJobOfferPdf(
  doc: JobOfferPdfDocument,
  fonts: FontSet,
  totalComp: string,
  hasAllowances: boolean,
): Uint8Array {
  const currency = (doc.baseCurrency?.trim().toUpperCase() || 'USD');
  const fmtMoney = (raw: string) => formatGlobalOfferMoney(raw, currency);

  const pdf = new PdfDocument(fonts, {
    title: jobOfferPdfTitle(doc.candidateName, doc.offerNumber, 'global'),
    author: sanitizeNoEmDash(doc.legalEntityName),
    subject: sanitizeNoEmDash(`Offer Letter ${doc.offerNumber}`),
  });
  const w = new OfferWriter(pdf, fonts);

  w.centered('OFFER OF EMPLOYMENT', { weight: 'bold', size: 14, color: INK }, 18);
  w.centered(sanitizeNoEmDash(doc.legalEntityName), { weight: 'bold', size: 10.5, color: INK }, 15);
  w.centered(`Reference: ${sanitizeNoEmDash(doc.offerNumber)}`, { weight: 'bold', size: 9.5, color: MUTED }, 14);
  w.gap(2);
  w.rule(0.8);
  w.gap(6);

  w.sectionHeading('1. Employer');
  w.keyValue('Company Name:', doc.legalEntityName);
  if (doc.legalEntityTaxCode) {
    w.keyValue('Tax / Registration ID:', doc.legalEntityTaxCode);
  }
  if (doc.legalEntityAddress) {
    w.keyValue('Address:', doc.legalEntityAddress);
  }

  w.sectionHeading('2. Candidate');
  w.keyValue('Full Name:', doc.candidateName);
  if (doc.candidateEmail) {
    w.keyValue('Email:', doc.candidateEmail);
  }
  if (doc.candidatePhone) {
    w.keyValue('Phone:', doc.candidatePhone);
  }

  w.sectionHeading('3. Role and Proposed Terms');
  w.paragraph(
    `We are pleased to offer ${doc.candidateName} the position below at ${doc.legalEntityName}, subject to the following terms:`,
  );
  w.gap(3);
  w.keyValue('Job Title:', doc.jobTitle);
  if (doc.departmentName) {
    w.keyValue('Department:', doc.departmentName);
  }
  if (doc.workLocation) {
    w.keyValue('Work Location:', doc.workLocation);
  }
  w.keyValue('Employment Type:', contractTypeLabelEn(doc.contractType));
  w.keyValue('Expected Start Date:', doc.startOn);
  if (doc.probationMonths !== null && doc.probationMonths > 0) {
    const unit = doc.probationMonths === 1 ? 'month' : 'months';
    w.keyValue('Probation Period:', `${doc.probationMonths} ${unit}`);
  }

  w.sectionHeading(`4. Monthly Compensation (Gross, ${currency})`);
  w.keyValue('Base Salary:', `${fmtMoney(doc.offeredBaseWage)} / month`);
  if (hasAllowances) {
    w.keyValue('Fixed Monthly Allowances:', `${fmtMoney(doc.allowancesWage)} / month`);
  }
  w.keyValue('Total Monthly Gross Compensation:', `${fmtMoney(totalComp)} / month`);
  if (doc.probationWage !== null) {
    w.keyValue('Probation Compensation:', `${fmtMoney(doc.probationWage)} / month`);
  }
  w.paragraph(
    'Statutory taxes, payroll withholdings, and benefits apply in accordance with the governing employment agreement and applicable local law.',
    SUBTLE,
  );

  if (doc.notes && doc.notes.trim().length > 0) {
    w.sectionHeading('5. Additional Notes and Terms');
    w.paragraph(doc.notes.trim());
  }

  const confirmHeading =
    doc.notes && doc.notes.trim().length > 0
      ? '6. Response Deadline and Acceptance'
      : '5. Response Deadline and Acceptance';
  w.sectionHeading(confirmHeading);
  if (doc.expiresOn) {
    w.paragraph(
      `This offer remains valid through ${doc.expiresOn}. Upon your written acceptance, both parties will execute the formal employment agreement.`,
    );
  } else {
    w.paragraph(
      'Upon your written acceptance of this offer letter, both parties will execute the formal employment agreement.',
    );
  }

  w.signatureColumns(doc.legalEntityName, doc.candidateName, doc.includeSignTags === true, 'global');
  return pdf.toBytes();
}

export function renderJobOfferPdf(
  doc: JobOfferPdfDocument,
  fonts: FontSet = contractFonts(),
): Uint8Array {
  const totalComp = computeOfferTotalCompensation(doc.offeredBaseWage, doc.allowancesWage);
  const hasAllowances = money(doc.allowancesWage).greaterThan(0);

  if (doc.localizationPack === 'global') {
    return renderGlobalJobOfferPdf(doc, fonts, totalComp, hasAllowances);
  }

  const pdf = new PdfDocument(fonts, {
    title: jobOfferPdfTitle(doc.candidateName, doc.offerNumber, 'vn'),
    author: sanitizeNoEmDash(doc.legalEntityName),
    subject: sanitizeNoEmDash(`Thư mời nhận việc số ${doc.offerNumber}`),
  });
  const w = new OfferWriter(pdf, fonts);

  w.centered('CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM', { weight: 'bold', size: 11, color: INK }, 15);
  w.centered('Độc lập - Tự do - Hạnh phúc', { weight: 'bold', size: 10, color: INK }, 14);
  w.gap(2);
  w.rule(0.8);
  w.gap(6);
  w.centered('THƯ MỜI NHẬN VIỆC', { weight: 'bold', size: 14, color: INK }, 18);
  w.centered(`Số: ${sanitizeNoEmDash(doc.offerNumber)}`, { weight: 'bold', size: 10, color: MUTED }, 15);
  w.gap(8);

  w.sectionHeading('1. Đơn vị tuyển dụng');
  w.keyValue('Tên đơn vị:', doc.legalEntityName);
  if (doc.legalEntityTaxCode) {
    w.keyValue('Mã số thuế:', doc.legalEntityTaxCode);
  }
  if (doc.legalEntityAddress) {
    w.keyValue('Địa chỉ:', doc.legalEntityAddress);
  }

  w.sectionHeading('2. Thông tin ứng viên');
  w.keyValue('Họ và tên:', doc.candidateName);
  if (doc.candidateEmail) {
    w.keyValue('Email liên hệ:', doc.candidateEmail);
  }
  if (doc.candidatePhone) {
    w.keyValue('Số điện thoại:', doc.candidatePhone);
  }

  w.sectionHeading('3. Vị trí và điều kiện làm việc dự kiến');
  w.paragraph(
    `Trân trọng chúc mừng Anh/Chị ${doc.candidateName} đã vượt qua quy trình phỏng vấn. ${doc.legalEntityName} trân trọng mời Anh/Chị gia nhập đội ngũ với các điều kiện đề xuất như sau:`,
  );
  w.gap(3);
  w.keyValue('Chức danh / Vị trí:', doc.jobTitle);
  if (doc.departmentName) {
    w.keyValue('Phòng ban / Bộ phận:', doc.departmentName);
  }
  if (doc.workLocation) {
    w.keyValue('Địa điểm làm việc:', doc.workLocation);
  }
  w.keyValue('Loại hợp đồng dự kiến:', contractTypeLabelVi(doc.contractType));
  w.keyValue('Ngày bắt đầu dự kiến:', vnDate(doc.startOn));
  if (doc.probationMonths !== null && doc.probationMonths > 0) {
    w.keyValue('Thời gian thử việc:', `${doc.probationMonths} tháng`);
  }

  w.sectionHeading('4. Chế độ đãi ngộ hàng tháng (Gross, VNĐ)');
  w.keyValue('Lương cơ bản chính thức:', `${vnMoney(doc.offeredBaseWage)} đồng/tháng`);
  if (hasAllowances) {
    w.keyValue('Phụ cấp cố định hàng tháng:', `${vnMoney(doc.allowancesWage)} đồng/tháng`);
  }
  w.keyValue('Tổng thu nhập Gross tháng:', `${vnMoney(totalComp)} đồng/tháng`);
  if (doc.probationWage !== null) {
    w.keyValue('Mức lương trong thời gian thử việc:', `${vnMoney(doc.probationWage)} đồng/tháng`);
  }
  w.paragraph(
    'Các chế độ bảo hiểm bắt buộc (BHXH, BHYT, BHTN) và thuế thu nhập cá nhân được thực hiện theo quy định của Bộ luật Lao động năm 2019 và pháp luật Việt Nam hiện hành.',
    SUBTLE,
  );

  if (doc.notes && doc.notes.trim().length > 0) {
    w.sectionHeading('5. Ghi chú và điều khoản bổ sung');
    w.paragraph(doc.notes.trim());
  }

  const confirmHeading = doc.notes && doc.notes.trim().length > 0 ? '6. Thời hạn phản hồi và xác nhận' : '5. Thời hạn phản hồi và xác nhận';
  w.sectionHeading(confirmHeading);
  if (doc.expiresOn) {
    w.paragraph(
      `Thư mời nhận việc này có hiệu lực phản hồi đến hết ngày ${vnDate(doc.expiresOn)}. Sau khi Anh/Chị xác nhận đồng ý, hai bên sẽ tiến hành ký kết Hợp đồng lao động chính thức theo đúng quy định pháp luật.`,
    );
  } else {
    w.paragraph(
      'Sau khi Anh/Chị xác nhận đồng ý với Thư mời nhận việc này, hai bên sẽ tiến hành ký kết Hợp đồng lao động chính thức theo đúng quy định pháp luật.',
    );
  }

  w.signatureColumns(doc.legalEntityName, doc.candidateName, doc.includeSignTags === true);
  return pdf.toBytes();
}
