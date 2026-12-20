// SPDX-License-Identifier: AGPL-3.0-only
// Zero-dependency pure-TS WinAnsi PDF 1.4 generators for Projects <-> eSign:
// 1. Change Order Addendum (Phu luc dieu chinh pham vi / phat sinh)
// 2. Handover Acceptance Pack Minutes (Bien ban nghiem thu ban giao / ket thuc retainer)
// Uses decimal.js (@ludy/l10n-vn) for all monetary & hour delta math, neutralizes injected
// anchor tags in user text, enforces strict client-safe redaction (never reads internal margin,
// labor cost, expenses, or retrospective notes), and emits deterministic {{signature, r1}},
// {{date, r1}}, and {{signature, r2}} anchors for crove-extract pdf_inspect & pdf_seal.
import { Decimal, money } from '@ludy/l10n-vn';
import {
  appendDualPartySignatureBlock,
  assembleSimplePdfBytes,
  createPdfLineComposer,
  sanitizePdfUserText,
  toPdfAsciiText,
} from './pdf-builder.ts';

export type ProjectEsignPdfLocale = 'vi' | 'en';

export interface ChangeOrderAddendumPdfInput {
  locale?: ProjectEsignPdfLocale;
  code: string;
  addendumDate: string;
  projectName: string;
  providerName: string;
  recipientName: string;
  recipientEmail?: string | null;
  title: string;
  description?: string | null;
  amountDelta: string;
  currency: string;
  currentBudgetAmount?: string | null;
  hoursDeltaMinutes?: number | null;
  currentBudgetHours?: string | null;
  scheduleDeltaDays?: number | null;
  currentTargetOn?: string | null;
  legalClauses?: readonly string[] | null;
}

export interface HandoverAcceptancePdfHoursSummary {
  totalLoggedHours?: string | null;
  billableHours?: string | null;
  budgetHours?: string | null;
}

export interface HandoverAcceptancePdfRetainerSummary {
  cycleLabel?: string | null;
  monthlyHours?: string | null;
  usedHours?: string | null;
  carryoverHours?: string | null;
  rolloverHours?: string | null;
}

export interface HandoverAcceptancePdfMilestone {
  name: string;
  status?: string | null;
  targetOn?: string | null;
  completedAt?: string | null;
  acceptanceCertificateCode?: string | null;
}

export interface HandoverAcceptancePdfDeliverable {
  title: string;
  status?: string | null;
  approvalStatus?: string | null;
  approvedByName?: string | null;
}

export interface HandoverAcceptancePdfInput {
  locale?: ProjectEsignPdfLocale;
  kind: 'completion' | 'retainer_end';
  handoverDate: string;
  projectName: string;
  projectBillingMode?: string | null;
  projectStartOn?: string | null;
  projectTargetOn?: string | null;
  providerName: string;
  recipientName: string;
  recipientEmail?: string | null;
  hours?: HandoverAcceptancePdfHoursSummary | null;
  retainer?: HandoverAcceptancePdfRetainerSummary | null;
  milestones: readonly HandoverAcceptancePdfMilestone[];
  deliverables: readonly HandoverAcceptancePdfDeliverable[];
  clientSummaryMd?: string | null;
  warrantyClauses?: readonly string[] | null;
}

const LOCAL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function slugSegment(raw: string, fallback: string, maxLen: number): string {
  const cleaned = toPdfAsciiText(raw)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, maxLen);
  return cleaned || fallback;
}

function safeDateSlug(raw: string, fallback: string): string {
  const digits = raw.replace(/[^0-9-]/g, '').slice(0, 10);
  return digits || fallback;
}

export function buildChangeOrderAddendumFilename(
  code: string,
  addendumDate: string,
  changeOrderId?: string,
): string {
  const safeCode = slugSegment(code, 'co', 24);
  const safeDate = safeDateSlug(addendumDate, 'addendum');
  const idSuffix = changeOrderId ? `-${slugSegment(changeOrderId, '', 8)}` : '';
  return `phu-luc-phat-sinh-${safeCode}-${safeDate}${idSuffix === '-' ? '' : idSuffix}.pdf`;
}

export function buildHandoverAcceptanceFilename(
  kind: 'completion' | 'retainer_end',
  handoverDate: string,
  packId?: string,
): string {
  const prefix = kind === 'retainer_end' ? 'bien-ban-ket-thuc-retainer' : 'bien-ban-nghiem-thu-ban-giao';
  const safeDate = safeDateSlug(handoverDate, 'handover');
  const idSuffix = packId ? `-${slugSegment(packId, '', 8)}` : '';
  return `${prefix}-${safeDate}${idSuffix === '-' ? '' : idSuffix}.pdf`;
}

function groupThousands(intDigits: string): string {
  return intDigits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

type DecimalValue = InstanceType<typeof Decimal>;

function formatDecimalAmount(value: DecimalValue, currency: string, signed: boolean): string {
  const upperCurrency = sanitizePdfUserText(currency, 'VND').toUpperCase() || 'VND';
  const isVnd = upperCurrency === 'VND';
  const rounded = isVnd
    ? value.isInteger()
      ? value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      : value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    : value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const sign = rounded.isNegative() ? '-' : signed && !rounded.isZero() ? '+' : '';
  const absFixed = isVnd && rounded.isInteger() ? rounded.abs().toFixed(0) : rounded.abs().toFixed(2);
  const [intPart = '0', fracPart] = absFixed.split('.');
  const formatted = fracPart !== undefined ? `${groupThousands(intPart)}.${fracPart}` : groupThousands(intPart);
  return `${sign}${formatted} ${upperCurrency}`;
}

function tryParseDecimal(raw: string | null | undefined): DecimalValue | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = money(trimmed);
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

function formatDecimalHours(value: DecimalValue, signed: boolean): string {
  const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const sign = rounded.isNegative() ? '-' : signed && !rounded.isZero() ? '+' : '';
  return `${sign}${rounded.abs().toFixed(2)}`;
}

function shiftIsoLocalDate(localDate: string, deltaDays: number): string | null {
  const match = LOCAL_DATE_RE.exec(localDate.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const base = new Date(Date.UTC(year, month - 1, day));
  if (
    base.getUTCFullYear() !== year ||
    base.getUTCMonth() !== month - 1 ||
    base.getUTCDate() !== day
  ) {
    return null;
  }
  base.setUTCDate(base.getUTCDate() + deltaDays);
  const y = String(base.getUTCFullYear()).padStart(4, '0');
  const m = String(base.getUTCMonth() + 1).padStart(2, '0');
  const d = String(base.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function cleanMarkdownLines(raw: string): string[] {
  const out: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const stripped = rawLine
      .trim()
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*+]\s+/, '- ')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_`~]/g, '');
    const safe = sanitizePdfUserText(stripped);
    if (safe) out.push(safe);
  }
  return out;
}

export function buildChangeOrderAddendumPdfBytes(input: ChangeOrderAddendumPdfInput): Uint8Array {
  const isEn = input.locale === 'en';
  const composer = createPdfLineComposer();
  const { pages, addLine } = composer;

  const safeCode = sanitizePdfUserText(input.code, 'CO-001');
  const safeDate = sanitizePdfUserText(input.addendumDate, 'N/A');
  const safeProject = sanitizePdfUserText(input.projectName, 'Project');
  const safeProvider = sanitizePdfUserText(input.providerName, 'Provider');
  const safeRecipient = sanitizePdfUserText(input.recipientName, 'Client');
  const safeEmail = input.recipientEmail?.trim()
    ? sanitizePdfUserText(input.recipientEmail.trim())
    : '';
  const safeTitle = sanitizePdfUserText(input.title, 'Change Order');
  const safeCurrency = sanitizePdfUserText(input.currency, 'VND').toUpperCase() || 'VND';

  if (isEn) {
    addLine('CONTRACT CHANGE ORDER ADDENDUM', { x: 162, size: 13.5, bold: true });
    addLine(`Reference: ${safeCode} | Effective Date: ${safeDate}`, {
      x: 162,
      size: 10,
      gapAfter: 10,
    });
  } else {
    addLine('CONG HOA XA HOI CHU NGHIA VIET NAM', { x: 185, size: 11, bold: true });
    addLine('Doc lap - Tu do - Hanh phuc', { x: 222, size: 10, gapAfter: 10 });
    addLine('PHU LUC DIEU CHINH PHAM VI VA PHAT SINH HOP DONG', { x: 102, size: 13, bold: true });
    addLine(`So phu luc / Addendum No.: ${safeCode} | Ngay lap / Date: ${safeDate}`, {
      x: 132,
      size: 10,
      gapAfter: 10,
    });
  }

  addLine(
    isEn ? '1. PROJECT & CONTRACTING PARTIES' : '1. THONG TIN DU AN VA CAC BEN (PROJECT & PARTIES)',
    { size: 11, bold: true, gapAfter: 2 },
  );
  addLine(isEn ? `Project: ${safeProject}` : `Du an / Project: ${safeProject}`, { bold: true });
  addLine(isEn ? `Addendum Code: ${safeCode}` : `Ma phu luc / Code: ${safeCode}`);
  addLine(
    isEn
      ? `Provider (Party A): ${safeProvider}`
      : `Ben thuc hien (Ben A - Provider): ${safeProvider}`,
  );
  addLine(
    isEn
      ? `Client (Party B): ${safeRecipient}`
      : `Ben su dung dich vu (Ben B - Client): ${safeRecipient}`,
  );
  if (safeEmail) {
    addLine(isEn ? `Client Email: ${safeEmail}` : `Email lien he Ben B / Client email: ${safeEmail}`);
  }
  composer.adjustY(-6);

  addLine(
    isEn ? '2. SCOPE CHANGE DESCRIPTION' : '2. NOI DUNG DIEU CHINH PHAM VI (SCOPE AMENDMENT)',
    { size: 11, bold: true, gapAfter: 2 },
  );
  addLine(isEn ? `Title: ${safeTitle}` : `Hang muc dieu chinh / Title: ${safeTitle}`, { bold: true });
  if (input.description?.trim()) {
    const descLines = cleanMarkdownLines(input.description);
    for (const line of descLines) {
      addLine(line, { x: 58, maxChars: 80, gapAfter: 1 });
    }
  }
  composer.adjustY(-6);

  addLine(
    isEn
      ? '3. COMMERCIAL, EFFORT & SCHEDULE IMPACT'
      : '3. TAC DONG NGAN SACH, GIO CONG VA TIEN DO (IMPACT SUMMARY)',
    { size: 11, bold: true, gapAfter: 2 },
  );

  const deltaDecimal = tryParseDecimal(input.amountDelta);
  const currentBudgetDecimal = tryParseDecimal(input.currentBudgetAmount);
  if (deltaDecimal !== null) {
    const deltaText = formatDecimalAmount(deltaDecimal, safeCurrency, true);
    if (currentBudgetDecimal !== null) {
      const nextBudget = currentBudgetDecimal.plus(deltaDecimal);
      const beforeText = formatDecimalAmount(currentBudgetDecimal, safeCurrency, false);
      const afterText = formatDecimalAmount(nextBudget, safeCurrency, false);
      addLine(
        isEn
          ? `Budget Delta: ${deltaText} (Budget: ${beforeText} -> ${afterText})`
          : `Chenh lech gia tri / Budget delta: ${deltaText} (${beforeText} -> ${afterText})`,
        { bold: true },
      );
    } else {
      addLine(
        isEn
          ? `Budget Delta: ${deltaText}`
          : `Chenh lech gia tri / Budget delta: ${deltaText}`,
        { bold: true },
      );
    }
  } else {
    const fallbackAmount = sanitizePdfUserText(input.amountDelta, '0');
    addLine(
      isEn
        ? `Budget Delta: ${fallbackAmount} ${safeCurrency}`
        : `Chenh lech gia tri / Budget delta: ${fallbackAmount} ${safeCurrency}`,
      { bold: true },
    );
  }

  const hoursDeltaMinutes = typeof input.hoursDeltaMinutes === 'number' && Number.isFinite(input.hoursDeltaMinutes)
    ? Math.trunc(input.hoursDeltaMinutes)
    : 0;
  const hoursDeltaDecimal = new Decimal(hoursDeltaMinutes).div(60);
  const currentHoursDecimal = tryParseDecimal(input.currentBudgetHours);
  const unitHours = isEn ? 'hours' : 'gio';
  if (hoursDeltaMinutes !== 0 || currentHoursDecimal !== null) {
    const deltaHoursText = `${formatDecimalHours(hoursDeltaDecimal, true)} ${unitHours}`;
    if (currentHoursDecimal !== null) {
      const nextHours = currentHoursDecimal.plus(hoursDeltaDecimal);
      addLine(
        isEn
          ? `Effort Delta: ${deltaHoursText} (${formatDecimalHours(currentHoursDecimal, false)} -> ${formatDecimalHours(nextHours, false)} ${unitHours})`
          : `Dieu chinh gio cong / Effort delta: ${deltaHoursText} (${formatDecimalHours(currentHoursDecimal, false)} -> ${formatDecimalHours(nextHours, false)} ${unitHours})`,
      );
    } else {
      addLine(
        isEn
          ? `Effort Delta: ${deltaHoursText}`
          : `Dieu chinh gio cong / Effort delta: ${deltaHoursText}`,
      );
    }
  } else {
    addLine(isEn ? 'Effort Delta: No change (0.00 hours)' : 'Dieu chinh gio cong / Effort delta: Khong doi (0.00 gio)');
  }

  const scheduleDeltaDays = typeof input.scheduleDeltaDays === 'number' && Number.isFinite(input.scheduleDeltaDays)
    ? Math.trunc(input.scheduleDeltaDays)
    : 0;
  const cleanTargetOn = input.currentTargetOn?.trim() ? sanitizePdfUserText(input.currentTargetOn.trim()) : '';
  const unitDays = isEn ? 'days' : 'ngay';
  if (scheduleDeltaDays !== 0) {
    const sign = scheduleDeltaDays > 0 ? '+' : '';
    const shifted = cleanTargetOn ? shiftIsoLocalDate(cleanTargetOn, scheduleDeltaDays) : null;
    if (shifted) {
      addLine(
        isEn
          ? `Schedule Delta: ${sign}${scheduleDeltaDays} ${unitDays} (Target date: ${cleanTargetOn} -> ${shifted})`
          : `Dieu chinh tien do / Schedule delta: ${sign}${scheduleDeltaDays} ${unitDays} (${cleanTargetOn} -> ${shifted})`,
      );
    } else {
      addLine(
        isEn
          ? `Schedule Delta: ${sign}${scheduleDeltaDays} ${unitDays}`
          : `Dieu chinh tien do / Schedule delta: ${sign}${scheduleDeltaDays} ${unitDays}`,
      );
    }
  } else {
    addLine(
      isEn
        ? `Schedule Delta: No change${cleanTargetOn ? ` (Target date: ${cleanTargetOn})` : ''}`
        : `Dieu chinh tien do / Schedule delta: Khong doi${cleanTargetOn ? ` (Ngay muc tieu: ${cleanTargetOn})` : ''}`,
    );
  }

  const defaultClauses = isEn
    ? [
        'This addendum forms an integral part of the master project agreement between Party A and Party B.',
        'All other terms and conditions of the original agreement remain unchanged and in full force.',
        'Budget and milestone adjustments take effect once approved and applied by the project manager after execution.',
      ]
    : [
        'Phu luc nay la mot bo phan khong tach roi cua hop dong / thoa thuan du an giua Ben A va Ben B.',
        'Cac dieu khoan khac cua hop dong goc khong bi dieu chinh boi phu luc nay van giu nguyen hieu luc.',
        'Dieu chinh ngan sach va tien do co hieu luc khi hai ben ky xac nhan va quan ly du an ap dung vao du an.',
      ];

  const customClauses = (input.legalClauses ?? [])
    .map((item) => sanitizePdfUserText(item))
    .filter((item) => item.length > 0);
  const clauses = customClauses.length > 0 ? customClauses : defaultClauses;

  composer.adjustY(-6);
  addLine(
    isEn ? '4. TERMS & EFFECTIVENESS' : '4. DIEU KHOAN HIEU LUC (TERMS & EFFECTIVENESS)',
    { size: 11, bold: true, gapAfter: 2 },
  );
  clauses.forEach((clause, idx) => {
    addLine(`${idx + 1}. ${clause}`, { x: 58, maxChars: 80, gapAfter: 2 });
  });

  composer.adjustY(-8);
  addLine(
    isEn
      ? 'By signing below, both parties confirm agreement to the scope, commercial, and schedule changes specified above.'
      : 'Hai ben thong nhat cac noi dung dieu chinh tren va ky xac nhan lam can cu thuc hien.',
    { size: 9.5, gapAfter: 16 },
  );

  appendDualPartySignatureBlock(composer, {
    leftHeading: isEn ? 'PARTY B (CLIENT)' : 'DAI DIEN BEN B (CLIENT)',
    leftSubtitle: isEn ? '(Authorized signature / Sign below)' : '(Ky xac nhan phu luc / Sign below)',
    leftCaption: safeRecipient,
    rightHeading: isEn ? 'PARTY A (PROVIDER)' : 'DAI DIEN BEN A (PROVIDER)',
    rightSubtitle: isEn ? '(Authorized representative)' : '(Dai dien don vi thuc hien / Authorized)',
    rightCaption: safeProvider,
  });

  return assembleSimplePdfBytes(pages);
}

export function buildHandoverAcceptancePdfBytes(input: HandoverAcceptancePdfInput): Uint8Array {
  const isEn = input.locale === 'en';
  const isRetainerEnd = input.kind === 'retainer_end';
  const composer = createPdfLineComposer();
  const { pages, addLine } = composer;

  const safeDate = sanitizePdfUserText(input.handoverDate, 'N/A');
  const safeProject = sanitizePdfUserText(input.projectName, 'Project');
  const safeProvider = sanitizePdfUserText(input.providerName, 'Provider');
  const safeRecipient = sanitizePdfUserText(input.recipientName, 'Client');
  const safeEmail = input.recipientEmail?.trim()
    ? sanitizePdfUserText(input.recipientEmail.trim())
    : '';
  const safeStartOn = input.projectStartOn?.trim()
    ? sanitizePdfUserText(input.projectStartOn.trim())
    : '';
  const safeTargetOn = input.projectTargetOn?.trim()
    ? sanitizePdfUserText(input.projectTargetOn.trim())
    : '';
  const safeBillingMode = input.projectBillingMode?.trim()
    ? sanitizePdfUserText(input.projectBillingMode.trim())
    : '';

  if (isEn) {
    addLine(
      isRetainerEnd
        ? 'RETAINER PERIOD CLOSURE & HANDOVER MINUTES'
        : 'PROJECT HANDOVER & ACCEPTANCE MINUTES',
      { x: isRetainerEnd ? 120 : 140, size: 13, bold: true },
    );
    addLine(`Handover Date: ${safeDate}`, { x: 225, size: 10, gapAfter: 10 });
  } else {
    addLine('CONG HOA XA HOI CHU NGHIA VIET NAM', { x: 185, size: 11, bold: true });
    addLine('Doc lap - Tu do - Hanh phuc', { x: 222, size: 10, gapAfter: 10 });
    addLine(
      isRetainerEnd
        ? 'BIEN BAN KET THUC CHU KY RETAINER VA BAN GIAO'
        : 'BIEN BAN NGHIEM THU VA BAN GIAO DU AN',
      { x: isRetainerEnd ? 112 : 142, size: 13, bold: true },
    );
    addLine(
      isRetainerEnd
        ? `RETAINER CLOSURE & HANDOVER MINUTES | Ngay lap / Date: ${safeDate}`
        : `PROJECT HANDOVER & ACCEPTANCE MINUTES | Ngay lap / Date: ${safeDate}`,
      { x: 112, size: 9.5, gapAfter: 10 },
    );
  }

  addLine(
    isEn ? '1. PROJECT & PARTIES' : '1. THONG TIN DU AN VA CAC BEN (PROJECT & PARTIES)',
    { size: 11, bold: true, gapAfter: 2 },
  );
  addLine(isEn ? `Project: ${safeProject}` : `Du an / Project: ${safeProject}`, { bold: true });
  addLine(
    isEn
      ? `Handover Type: ${isRetainerEnd ? 'Retainer Period Closure' : 'Project Completion Handover'}`
      : `Loai ban giao / Handover type: ${isRetainerEnd ? 'Ket thuc chu ky retainer' : 'Nghiem thu hoan thanh du an'}`,
  );
  if (safeBillingMode) {
    addLine(
      isEn
        ? `Engagement Model: ${safeBillingMode}`
        : `Hinh thuc hop tac / Billing model: ${safeBillingMode}`,
    );
  }
  if (safeStartOn || safeTargetOn) {
    addLine(
      isEn
        ? `Schedule Window: ${safeStartOn || 'N/A'} -> ${safeTargetOn || 'N/A'}`
        : `Thoi gian thuc hien / Schedule: ${safeStartOn || 'N/A'} -> ${safeTargetOn || 'N/A'}`,
    );
  }
  addLine(
    isEn
      ? `Provider (Party A): ${safeProvider}`
      : `Ben ban giao (Ben A - Provider): ${safeProvider}`,
  );
  addLine(
    isEn
      ? `Client (Party B): ${safeRecipient}`
      : `Ben nhan ban giao (Ben B - Client): ${safeRecipient}`,
  );
  if (safeEmail) {
    addLine(isEn ? `Client Email: ${safeEmail}` : `Email lien he Ben B / Client email: ${safeEmail}`);
  }

  let sectionNo = 2;

  const totalLogged = tryParseDecimal(input.hours?.totalLoggedHours);
  const billable = tryParseDecimal(input.hours?.billableHours);
  const budgetHours = tryParseDecimal(input.hours?.budgetHours);
  const hasHours = totalLogged !== null || billable !== null || budgetHours !== null;

  const retainerCycle = input.retainer?.cycleLabel?.trim()
    ? sanitizePdfUserText(input.retainer.cycleLabel.trim())
    : '';
  const retainerMonthly = tryParseDecimal(input.retainer?.monthlyHours);
  const retainerUsed = tryParseDecimal(input.retainer?.usedHours);
  const retainerCarryover = tryParseDecimal(input.retainer?.carryoverHours);
  const retainerRollover = tryParseDecimal(input.retainer?.rolloverHours);
  const hasRetainer =
    retainerCycle.length > 0 ||
    retainerMonthly !== null ||
    retainerUsed !== null ||
    retainerCarryover !== null ||
    retainerRollover !== null;

  if (hasHours || hasRetainer) {
    composer.adjustY(-6);
    addLine(
      isEn
        ? `${sectionNo}. DELIVERY HOURS & RETAINER SUMMARY`
        : `${sectionNo}. TONG HOP GIO THUC HIEN VA RETAINER (HOURS & RETAINER)`,
      { size: 11, bold: true, gapAfter: 2 },
    );
    sectionNo += 1;

    const unitH = isEn ? 'hours' : 'gio';
    if (totalLogged !== null) {
      addLine(
        isEn
          ? `- Total Logged Effort: ${formatDecimalHours(totalLogged, false)} ${unitH}`
          : `- Tong gio thuc hien / Total logged: ${formatDecimalHours(totalLogged, false)} ${unitH}`,
        { x: 58 },
      );
    }
    if (billable !== null) {
      addLine(
        isEn
          ? `- Billable Effort: ${formatDecimalHours(billable, false)} ${unitH}`
          : `- Gio tinh phi / Billable hours: ${formatDecimalHours(billable, false)} ${unitH}`,
        { x: 58 },
      );
    }
    if (budgetHours !== null) {
      addLine(
        isEn
          ? `- Agreed Hours Budget: ${formatDecimalHours(budgetHours, false)} ${unitH}`
          : `- Dinh muc gio thoa thuan / Budget hours: ${formatDecimalHours(budgetHours, false)} ${unitH}`,
        { x: 58 },
      );
    }

    if (retainerCycle) {
      addLine(isEn ? `- Retainer Cycle: ${retainerCycle}` : `- Chu ky retainer / Cycle: ${retainerCycle}`, { x: 58 });
    }
    if (retainerMonthly !== null || retainerUsed !== null) {
      addLine(
        isEn
          ? `- Retainer Allocation / Used: ${retainerMonthly !== null ? formatDecimalHours(retainerMonthly, false) : 'N/A'} / ${retainerUsed !== null ? formatDecimalHours(retainerUsed, false) : 'N/A'} ${unitH}`
          : `- Gio retainer dinh muc / da su dung: ${retainerMonthly !== null ? formatDecimalHours(retainerMonthly, false) : 'N/A'} / ${retainerUsed !== null ? formatDecimalHours(retainerUsed, false) : 'N/A'} ${unitH}`,
        { x: 58 },
      );
    }
    if (retainerCarryover !== null || retainerRollover !== null) {
      addLine(
        isEn
          ? `- Carryover / Rollover: ${retainerCarryover !== null ? formatDecimalHours(retainerCarryover, false) : '0.00'} / ${retainerRollover !== null ? formatDecimalHours(retainerRollover, false) : '0.00'} ${unitH}`
          : `- Gio chuyen ky truoc / chuyen ky sau: ${retainerCarryover !== null ? formatDecimalHours(retainerCarryover, false) : '0.00'} / ${retainerRollover !== null ? formatDecimalHours(retainerRollover, false) : '0.00'} ${unitH}`,
        { x: 58 },
      );
    }
  }

  composer.adjustY(-6);
  addLine(
    isEn
      ? `${sectionNo}. ACCEPTED MILESTONES`
      : `${sectionNo}. CAC COT MOC DA THUC HIEN VA NGHIEM THU (MILESTONES)`,
    { size: 11, bold: true, gapAfter: 2 },
  );
  sectionNo += 1;
  if (input.milestones.length === 0) {
    addLine(
      isEn
        ? 'No milestone records listed in this handover snapshot.'
        : 'Khong co cot moc rieng le trong ban tong hop nay.',
      { x: 58 },
    );
  } else {
    input.milestones.forEach((ms, idx) => {
      const name = sanitizePdfUserText(ms.name, `Milestone ${idx + 1}`);
      const parts: string[] = [];
      if (ms.status?.trim()) parts.push(sanitizePdfUserText(ms.status.trim()));
      if (ms.targetOn?.trim()) parts.push(`due ${sanitizePdfUserText(ms.targetOn.trim())}`);
      if (ms.completedAt?.trim()) parts.push(`done ${sanitizePdfUserText(ms.completedAt.trim().slice(0, 10))}`);
      if (ms.acceptanceCertificateCode?.trim()) {
        parts.push(`cert ${sanitizePdfUserText(ms.acceptanceCertificateCode.trim())}`);
      }
      const suffix = parts.length > 0 ? ` [${parts.join(' | ')}]` : '';
      addLine(`${idx + 1}. ${name}${suffix}`, { x: 58, maxChars: 80, gapAfter: 2 });
    });
  }

  composer.adjustY(-6);
  addLine(
    isEn
      ? `${sectionNo}. CLIENT DELIVERABLES`
      : `${sectionNo}. HANG MUC BAN GIAO CHO KHACH HANG (DELIVERABLES)`,
    { size: 11, bold: true, gapAfter: 2 },
  );
  sectionNo += 1;
  if (input.deliverables.length === 0) {
    addLine(
      isEn
        ? 'All agreed project outputs and handover assets have been delivered to Party B.'
        : 'Toan bo hang muc va tai lieu theo thoa thuan du an da duoc ban giao cho Ben B.',
      { x: 58 },
    );
  } else {
    input.deliverables.forEach((item, idx) => {
      const title = sanitizePdfUserText(item.title, `Deliverable ${idx + 1}`);
      const meta: string[] = [];
      if (item.approvalStatus?.trim()) meta.push(sanitizePdfUserText(item.approvalStatus.trim()));
      else if (item.status?.trim()) meta.push(sanitizePdfUserText(item.status.trim()));
      if (item.approvedByName?.trim()) {
        meta.push(
          isEn
            ? `approved by ${sanitizePdfUserText(item.approvedByName.trim())}`
            : `duyet boi ${sanitizePdfUserText(item.approvedByName.trim())}`,
        );
      }
      const suffix = meta.length > 0 ? ` (${meta.join(' - ')})` : '';
      addLine(`${idx + 1}. ${title}${suffix}`, { x: 58, maxChars: 80, gapAfter: 2 });
    });
  }

  if (input.clientSummaryMd?.trim()) {
    const summaryLines = cleanMarkdownLines(input.clientSummaryMd);
    if (summaryLines.length > 0) {
      composer.adjustY(-6);
      addLine(
        isEn
          ? `${sectionNo}. HANDOVER SUMMARY`
          : `${sectionNo}. TOM TAT BAN GIAO (CLIENT SUMMARY)`,
        { size: 11, bold: true, gapAfter: 2 },
      );
      sectionNo += 1;
      for (const line of summaryLines) {
        addLine(line, { x: 58, maxChars: 80, gapAfter: 1 });
      }
    }
  }

  const warrantyLines = (input.warrantyClauses ?? [])
    .map((clause) => sanitizePdfUserText(clause))
    .filter((clause) => clause.length > 0);
  if (warrantyLines.length > 0) {
    composer.adjustY(-6);
    addLine(
      isEn
        ? `${sectionNo}. WARRANTY & POST-HANDOVER TERMS`
        : `${sectionNo}. DIEU KHOAN BAO HANH VA HO TRO SAU BAN GIAO (WARRANTY)`,
      { size: 11, bold: true, gapAfter: 2 },
    );
    warrantyLines.forEach((clause, idx) => {
      addLine(`${idx + 1}. ${clause}`, { x: 58, maxChars: 80, gapAfter: 2 });
    });
  }

  composer.adjustY(-8);
  addLine(
    isEn
      ? 'Both parties confirm that the deliverables and handover records above are complete and accepted.'
      : 'Hai ben xac nhan cac hang muc va tai lieu ban giao neu tren da hoan thanh dung yeu cau va dong y nghiem thu.',
    { size: 9.5, gapAfter: 16 },
  );

  appendDualPartySignatureBlock(composer, {
    leftHeading: isEn ? 'PARTY B (CLIENT)' : 'DAI DIEN BEN B (CLIENT)',
    leftSubtitle: isEn ? '(Acceptance signature / Sign below)' : '(Ky xac nhan nghiem thu / Sign below)',
    leftCaption: safeRecipient,
    rightHeading: isEn ? 'PARTY A (PROVIDER)' : 'DAI DIEN BEN A (PROVIDER)',
    rightSubtitle: isEn ? '(Authorized handover representative)' : '(Dai dien don vi ban giao / Authorized)',
    rightCaption: safeProvider,
  });

  return assembleSimplePdfBytes(pages);
}
