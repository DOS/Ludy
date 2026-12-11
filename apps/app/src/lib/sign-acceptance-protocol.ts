// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Acceptance & Liquidation protocol builder for completed eSign contracts (Slice 44, #8002).
// Computes VND settlement totals strictly through Decimal (@ludy/l10n-vn), maps protocol kinds to
// existing SignFollowupRelationshipKind lineage values, and builds validated SignContractDraftVariables
// for both server Unicode PDF rendering and offline A4 PDF fallback (100% AI-off).
import { Decimal } from '@ludy/l10n-vn';
import {
  vietnamToday,
  type SignContractClauseItem,
  type SignContractDraftVariables,
  type SignContractPartyInput,
  type SignFollowupRelationshipKind,
} from '@ludy/kernel-contract';
import {
  formatStarterAmountDisplay,
  neutralizeClientContractText,
  normalizeStarterDecimalValue,
} from './sign-starter-pdf.ts';

export const SIGN_ACCEPTANCE_PROTOCOL_KINDS = [
  'acceptance_minutes',
  'liquidation_minutes',
  'combined_acceptance_liquidation',
] as const;

export type SignAcceptanceProtocolKind = (typeof SIGN_ACCEPTANCE_PROTOCOL_KINDS)[number];

interface ProtocolSettlementInstallmentLike {
  amount: string;
  status: 'pending' | 'paid' | 'waived';
  dueDate?: string | null | undefined;
}

interface ProtocolSettlementSummary {
  totalValueVnd: string;
  paidAmountVnd: string;
  remainingAmountVnd: string;
  paidCount: number;
  pendingCount: number;
  overdueCount: number;
  waivedCount: number;
  hasInstallments: boolean;
  fullySettled: boolean;
}

interface ProtocolSignerLike {
  name: string;
  roleLabel?: string | null | undefined;
}

type DecimalValue = InstanceType<typeof Decimal>;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function toNonNegativeDecimal(raw: string | null | undefined): DecimalValue {
  if (!raw) return new Decimal(0);
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/.test(trimmed)) {
    return new Decimal(0);
  }
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || dec.isNegative()) return new Decimal(0);
    return dec;
  } catch {
    return new Decimal(0);
  }
}

function formatDecimalString(dec: DecimalValue): string {
  const fixed = dec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed();
  if (!fixed.includes('.')) return fixed;
  const trimmed = fixed.replace(/\.?0+$/, '');
  return trimmed.length > 0 ? trimmed : '0';
}

export function mapProtocolKindToRelationshipKind(
  kind: SignAcceptanceProtocolKind,
): SignFollowupRelationshipKind {
  return kind === 'acceptance_minutes' ? 'addendum' : 'termination';
}

export function computeProtocolSettlementSummary(input: {
  parentContractValueVnd?: string | null | undefined;
  installments?: ReadonlyArray<ProtocolSettlementInstallmentLike> | null | undefined;
  todayIso?: string | undefined;
}): ProtocolSettlementSummary {
  const items = input.installments ?? [];
  const today = input.todayIso && ISO_DATE_RE.test(input.todayIso) ? input.todayIso : vietnamToday();

  let paidDec = new Decimal(0);
  let pendingDec = new Decimal(0);
  let paidCount = 0;
  let pendingCount = 0;
  let overdueCount = 0;
  let waivedCount = 0;

  for (const item of items) {
    if (item.status === 'waived') {
      waivedCount += 1;
      continue;
    }
    const amt = toNonNegativeDecimal(item.amount);
    if (item.status === 'paid') {
      paidDec = paidDec.plus(amt);
      paidCount += 1;
    } else {
      pendingDec = pendingDec.plus(amt);
      pendingCount += 1;
      if (item.dueDate && ISO_DATE_RE.test(item.dueDate) && item.dueDate < today) {
        overdueCount += 1;
      }
    }
  }

  const parentContractDec = toNonNegativeDecimal(input.parentContractValueVnd);
  const activeInstallmentTotal = paidDec.plus(pendingDec);
  const hasActiveInstallments = paidCount + pendingCount > 0;
  const hasInstallments = items.length > 0;

  let totalDec: DecimalValue;
  if (parentContractDec.greaterThan(0)) {
    totalDec = parentContractDec;
  } else if (activeInstallmentTotal.greaterThan(0)) {
    totalDec = activeInstallmentTotal;
  } else {
    totalDec = new Decimal(0);
  }

  let remainingDec: DecimalValue;
  if (hasActiveInstallments) {
    if (parentContractDec.greaterThan(0) && waivedCount === 0) {
      const diff = totalDec.minus(paidDec);
      remainingDec = diff.isNegative() ? new Decimal(0) : diff;
    } else {
      remainingDec = pendingDec;
    }
  } else if (waivedCount > 0) {
    remainingDec = new Decimal(0);
  } else {
    remainingDec = totalDec;
  }

  const fullySettled =
    remainingDec.isZero() && (paidDec.greaterThan(0) || (waivedCount > 0 && pendingCount === 0));

  return {
    totalValueVnd: formatDecimalString(totalDec),
    paidAmountVnd: formatDecimalString(paidDec),
    remainingAmountVnd: formatDecimalString(remainingDec),
    paidCount,
    pendingCount,
    overdueCount,
    waivedCount,
    hasInstallments,
    fullySettled,
  };
}

function sanitizeParty(
  raw: {
    name: string;
    taxCode?: string | null | undefined;
    representative?: string | null | undefined;
    roleTitle?: string | null | undefined;
  },
  fallbackName: string,
): SignContractPartyInput {
  const cleanName = neutralizeClientContractText(raw.name).slice(0, 200) || fallbackName;
  const cleanTaxCode = raw.taxCode ? neutralizeClientContractText(raw.taxCode).slice(0, 32) : '';
  const cleanRep = raw.representative ? neutralizeClientContractText(raw.representative).slice(0, 160) : '';
  const cleanRole = raw.roleTitle ? neutralizeClientContractText(raw.roleTitle).slice(0, 120) : '';
  return {
    name: cleanName,
    ...(cleanTaxCode ? { taxCode: cleanTaxCode } : {}),
    ...(cleanRep ? { representative: cleanRep } : {}),
    ...(cleanRole ? { roleTitle: cleanRole } : {}),
  };
}

export function resolveProtocolParties(input: {
  signers?: ReadonlyArray<ProtocolSignerLike> | null | undefined;
  buyerName?: string | null | undefined;
  buyerTaxCode?: string | null | undefined;
  locale: 'vi' | 'en';
}): { partyA: SignContractPartyInput; partyB: SignContractPartyInput } {
  const cleanedSigners = (input.signers ?? [])
    .map((s) => ({
      name: neutralizeClientContractText(s.name),
      roleLabel: s.roleLabel ? neutralizeClientContractText(s.roleLabel) : null,
    }))
    .filter((s) => s.name.length > 0);

  const fallbackA = input.locale === 'en' ? 'Party A' : 'Bên A';
  const fallbackB = input.locale === 'en' ? 'Party B' : 'Bên B';

  const first = cleanedSigners[0] ?? null;
  const second = cleanedSigners[1] ?? null;
  const cleanBuyer = input.buyerName ? neutralizeClientContractText(input.buyerName) : '';

  const partyA = sanitizeParty(
    {
      name: first?.name || fallbackA,
      roleTitle: first?.roleLabel ?? null,
    },
    fallbackA,
  );

  const partyBName = cleanBuyer || second?.name || fallbackB;
  const partyBRep =
    cleanBuyer && second?.name && second.name.toLowerCase() !== cleanBuyer.toLowerCase()
      ? second.name
      : null;

  const partyB = sanitizeParty(
    {
      name: partyBName,
      taxCode: input.buyerTaxCode ?? null,
      representative: partyBRep,
      roleTitle: second?.roleLabel ?? null,
    },
    fallbackB,
  );

  return { partyA, partyB };
}

export function buildDefaultProtocolTitle(
  kind: SignAcceptanceProtocolKind,
  parentTitle: string,
  locale: 'vi' | 'en',
): string {
  const cleanParent = neutralizeClientContractText(parentTitle) || (locale === 'en' ? 'Contract' : 'Hợp đồng');
  const prefix =
    locale === 'en'
      ? kind === 'acceptance_minutes'
        ? 'Acceptance minutes'
        : kind === 'liquidation_minutes'
          ? 'Liquidation minutes'
          : 'Acceptance & liquidation protocol'
      : kind === 'acceptance_minutes'
        ? 'Biên bản nghiệm thu'
        : kind === 'liquidation_minutes'
          ? 'Biên bản thanh lý'
          : 'Biên bản nghiệm thu & thanh lý';
  return `${prefix} - ${cleanParent}`.slice(0, 280);
}

export function buildAcceptanceProtocolDraftVariables(input: {
  protocolKind: SignAcceptanceProtocolKind;
  parentTitle: string;
  parentCertificateCode?: string | null | undefined;
  effectiveDate?: string | null | undefined;
  signers?: ReadonlyArray<ProtocolSignerLike> | null | undefined;
  buyerName?: string | null | undefined;
  buyerTaxCode?: string | null | undefined;
  settlement: ProtocolSettlementSummary;
  notes?: string | null | undefined;
  locale: 'vi' | 'en';
}): SignContractDraftVariables {
  const cleanParent = neutralizeClientContractText(input.parentTitle) || (input.locale === 'en' ? 'Contract' : 'Hợp đồng');
  const cleanCert = input.parentCertificateCode
    ? neutralizeClientContractText(input.parentCertificateCode).slice(0, 80)
    : null;
  const effectiveDate =
    input.effectiveDate && ISO_DATE_RE.test(input.effectiveDate.trim())
      ? input.effectiveDate.trim()
      : vietnamToday();
  const cleanNotes = input.notes ? neutralizeClientContractText(input.notes) : '';

  const { partyA, partyB } = resolveProtocolParties({
    signers: input.signers,
    buyerName: input.buyerName,
    buyerTaxCode: input.buyerTaxCode,
    locale: input.locale,
  });

  const totalFmt = formatStarterAmountDisplay(input.settlement.totalValueVnd, 'VND');
  const paidFmt = formatStarterAmountDisplay(input.settlement.paidAmountVnd, 'VND');
  const remainingFmt = formatStarterAmountDisplay(input.settlement.remainingAmountVnd, 'VND');

  const isEn = input.locale === 'en';
  const refSuffix = cleanCert ? (isEn ? ` (Cert: ${cleanCert})` : ` (Mã chứng thư: ${cleanCert})`) : '';

  const scopeBase = isEn
    ? input.protocolKind === 'acceptance_minutes'
      ? `Acceptance of completed deliverables under "${cleanParent}"${refSuffix}. Total: ${totalFmt}, Paid: ${paidFmt}, Remaining: ${remainingFmt}.`
      : input.protocolKind === 'liquidation_minutes'
        ? `Liquidation and final settlement of "${cleanParent}"${refSuffix}. Total: ${totalFmt}, Paid: ${paidFmt}, Remaining: ${remainingFmt}.`
        : `Combined acceptance of deliverables and contract liquidation for "${cleanParent}"${refSuffix}. Total: ${totalFmt}, Paid: ${paidFmt}, Remaining: ${remainingFmt}.`
    : input.protocolKind === 'acceptance_minutes'
      ? `Nghiệm thu kết quả bàn giao theo Hợp đồng "${cleanParent}"${refSuffix}. Tổng giá trị: ${totalFmt}, Đã thanh toán: ${paidFmt}, Còn lại: ${remainingFmt}.`
      : input.protocolKind === 'liquidation_minutes'
        ? `Thanh lý và đối chiếu công nợ Hợp đồng "${cleanParent}"${refSuffix}. Tổng giá trị: ${totalFmt}, Đã thanh toán: ${paidFmt}, Còn lại: ${remainingFmt}.`
        : `Nghiệm thu kết quả bàn giao và thanh lý gộp Hợp đồng "${cleanParent}"${refSuffix}. Tổng giá trị: ${totalFmt}, Đã thanh toán: ${paidFmt}, Còn lại: ${remainingFmt}.`;

  const scopeSummary = (cleanNotes ? `${scopeBase} ${cleanNotes}` : scopeBase).slice(0, 3000);

  const clause1Heading = isEn
    ? input.protocolKind === 'acceptance_minutes'
      ? 'Article 1. Deliverable Acceptance Confirmation'
      : input.protocolKind === 'liquidation_minutes'
        ? 'Article 1. Contract Liquidation Confirmation'
        : 'Article 1. Combined Acceptance & Liquidation'
    : input.protocolKind === 'acceptance_minutes'
      ? 'Điều 1. Xác nhận nghiệm thu bàn giao'
      : input.protocolKind === 'liquidation_minutes'
        ? 'Điều 1. Xác nhận thanh lý hợp đồng'
        : 'Điều 1. Xác nhận nghiệm thu và thanh lý hợp đồng';

  const clause1DefaultBody = isEn
    ? input.protocolKind === 'acceptance_minutes'
      ? `Both parties confirm that the deliverables under "${cleanParent}" have been completed and accepted on ${effectiveDate}.`
      : input.protocolKind === 'liquidation_minutes'
        ? `Both parties confirm completion of obligations and agree to liquidate "${cleanParent}" effective ${effectiveDate}.`
        : `Both parties confirm acceptance of all deliverables and agree to liquidate "${cleanParent}" effective ${effectiveDate}.`
    : input.protocolKind === 'acceptance_minutes'
      ? `Hai bên xác nhận hạng mục bàn giao theo Hợp đồng "${cleanParent}" đã hoàn thành và được nghiệm thu vào ngày ${effectiveDate}.`
      : input.protocolKind === 'liquidation_minutes'
        ? `Hai bên xác nhận hoàn tất nghĩa vụ và thống nhất thanh lý Hợp đồng "${cleanParent}" kể từ ngày ${effectiveDate}.`
        : `Hai bên xác nhận nghiệm thu đầy đủ hạng mục bàn giao và thống nhất thanh lý Hợp đồng "${cleanParent}" kể từ ngày ${effectiveDate}.`;

  const clause1Body = (cleanNotes ? `${clause1DefaultBody} ${cleanNotes}` : clause1DefaultBody).slice(0, 3000);

  const clause2Heading = isEn
    ? 'Article 2. Financial Settlement Summary'
    : 'Điều 2. Đối chiếu giá trị và thanh toán';

  const settlementStatusLine = input.settlement.fullySettled
    ? isEn
      ? 'Status: Fully settled with no remaining balance.'
      : 'Tình trạng: Đã hoàn tất thanh toán, không còn công nợ.'
    : isEn
      ? `Remaining balance to settle: ${remainingFmt}.`
      : `Số tiền còn lại cần thanh toán: ${remainingFmt}.`;

  const clause2Body = (
    isEn
      ? `Total contract value: ${totalFmt}. Total paid: ${paidFmt}. ${settlementStatusLine}`
      : `Tổng giá trị hợp đồng: ${totalFmt}. Đã thanh toán: ${paidFmt}. ${settlementStatusLine}`
  ).slice(0, 3000);

  const customClauses: SignContractClauseItem[] = [
    { heading: clause1Heading, body: clause1Body, proposedByAi: false },
    { heading: clause2Heading, body: clause2Body, proposedByAi: false },
  ];

  const normalizedTotal = normalizeStarterDecimalValue(input.settlement.totalValueVnd);
  const contractValue = normalizedTotal && normalizedTotal !== '0' ? normalizedTotal : null;

  return {
    templateKind: input.protocolKind,
    contractNumber: cleanCert,
    partyA,
    partyB,
    scopeSummary,
    contractValue,
    currency: 'VND',
    effectiveDate,
    expiryDate: null,
    customClauses,
  };
}
