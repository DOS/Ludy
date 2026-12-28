// SPDX-License-Identifier: AGPL-3.0-only
// Pure Decree 70/2025/ND-CP e-invoice compliance guard helpers (effective 2025-06-01; #13400).
// Checks: (1) unilateral cancellation warning (>= 2025-06-01), (2) B2B replacement/adjustment
// written agreement minutes requirement, and (3) POS cash-register (MTT) advisory for retail,
// food & beverage, hospitality, and passenger transport.
// Advisory/commentary only (pending accountant #61 confirmation): never auto-blocks or posts entries.
import type { BuyerKind } from '@ludy/kernel-contract';
import { isCalendarDate, type LegalCitationId } from '@ludy/l10n-vn';

export const DECREE_70_EFFECTIVE_FROM = '2025-06-01' as const;
export const DECREE_70_LEGAL_REF_ID: LegalCitationId = 'vn/nd/70-2025-nd-cp/art-1';

export const MTT_MANDATED_SECTORS = [
  'retail',
  'food_and_beverage',
  'hospitality',
  'passenger_transport',
] as const;
export type MttMandatedSector = (typeof MTT_MANDATED_SECTORS)[number];

export type Decree70EventKind = 'issue' | 'replacement' | 'adjustment' | 'cancellation';

export type Decree70FindingCode =
  | 'unilateral_cancellation_disallowed'
  | 'b2b_agreement_minutes_missing'
  | 'mtt_cash_register_advisory';

export type Decree70Severity = 'high' | 'medium' | 'low';

export interface Decree70GuardInput {
  eventKind: Decree70EventKind;
  /** Effective date of the invoice/action (YYYY-MM-DD). */
  eventDate: string;
  /** Original invoice issue date (YYYY-MM-DD) when cancelling/replacing/adjusting. */
  originalInvoiceDate?: string | null | undefined;
  buyerKind: BuyerKind;
  /** True when a signed written agreement minute exists between seller and business buyer. */
  hasWrittenAgreementMinutes?: boolean | undefined;
  /** Optional business sector for MTT cash-register advisory checks. */
  sector?: string | null | undefined;
  /** Optional invoice channel indicator ('pos_cash_register' skips the MTT advisory). */
  invoiceChannel?: 'standard' | 'pos_cash_register' | null | undefined;
}

export interface Decree70Finding {
  code: Decree70FindingCode;
  severity: Decree70Severity;
  legalRefId: LegalCitationId;
  status: 'commentary';
  requiresAccountantSignOff: true;
  neverAutoBlocks: true;
  messageVi: string;
  messageEn: string;
}

export interface Decree70GuardResult {
  effective: boolean;
  legalRefId: LegalCitationId;
  findings: Decree70Finding[];
}

const MTT_SECTOR_SET = new Set<string>(MTT_MANDATED_SECTORS);

function normalizeSector(raw: string | null | undefined): string {
  return (raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

export function isDecree70Effective(isoDate: string): boolean {
  return isCalendarDate(isoDate) && isoDate >= DECREE_70_EFFECTIVE_FROM;
}

export function isMttMandatedSector(sector: string | null | undefined): sector is MttMandatedSector {
  return MTT_SECTOR_SET.has(normalizeSector(sector));
}

/**
 * Evaluates deterministic Decree 70/2025/ND-CP e-invoice guards for an invoice event date.
 * Pre-2025-06-01 events emit no Decree 70 findings.
 */
export function evaluateDecree70Guards(input: Decree70GuardInput): Decree70GuardResult {
  const effective = isDecree70Effective(input.eventDate);
  if (!effective) {
    return {
      effective: false,
      legalRefId: DECREE_70_LEGAL_REF_ID,
      findings: [],
    };
  }

  const findings: Decree70Finding[] = [];

  if (input.eventKind === 'cancellation') {
    findings.push({
      code: 'unilateral_cancellation_disallowed',
      severity: 'high',
      legalRefId: DECREE_70_LEGAL_REF_ID,
      status: 'commentary',
      requiresAccountantSignOff: true,
      neverAutoBlocks: true,
      messageVi:
        'Nghị định 70/2025/NĐ-CP (hiệu lực từ 01/06/2025) không còn cho phép tự hủy hóa đơn điện tử đã lập sai; hãy lập hóa đơn thay thế hoặc điều chỉnh và chờ kế toán xác nhận.',
      messageEn:
        'Decree 70/2025/ND-CP (effective 2025-06-01) repealed unilateral cancellation of issued e-invoices; issue a replacement or adjustment invoice instead pending accountant review.',
    });
  }

  if (
    (input.eventKind === 'replacement' || input.eventKind === 'adjustment') &&
    input.buyerKind === 'business' &&
    input.hasWrittenAgreementMinutes !== true
  ) {
    findings.push({
      code: 'b2b_agreement_minutes_missing',
      severity: 'medium',
      legalRefId: DECREE_70_LEGAL_REF_ID,
      status: 'commentary',
      requiresAccountantSignOff: true,
      neverAutoBlocks: true,
      messageVi:
        'Hóa đơn thay thế/điều chỉnh B2B từ 01/06/2025 cần có biên bản thỏa thuận điện tử/văn bản giữa hai bên trước khi lập (Nghị định 70/2025/NĐ-CP).',
      messageEn:
        'B2B replacement or adjustment e-invoices from 2025-06-01 require signed written agreement minutes between seller and buyer (Decree 70/2025/ND-CP).',
    });
  }

  if (
    input.eventKind !== 'cancellation' &&
    isMttMandatedSector(input.sector) &&
    input.invoiceChannel !== 'pos_cash_register'
  ) {
    findings.push({
      code: 'mtt_cash_register_advisory',
      severity: 'low',
      legalRefId: DECREE_70_LEGAL_REF_ID,
      status: 'commentary',
      requiresAccountantSignOff: true,
      neverAutoBlocks: true,
      messageVi:
        'Ngành bán lẻ, ăn uống, lưu trú hoặc vận tải hành khách có thể thuộc diện bắt buộc dùng hóa đơn khởi tạo từ máy tính tiền (MTT) theo Nghị định 70/2025/NĐ-CP; kế toán cần kiểm tra ngưỡng doanh thu áp dụng.',
      messageEn:
        'Retail, food and beverage, hospitality, and passenger transport businesses may be required to issue POS cash-register (MTT) e-invoices under Decree 70/2025/ND-CP; accountant should verify threshold applicability.',
    });
  }

  return {
    effective: true,
    legalRefId: DECREE_70_LEGAL_REF_ID,
    findings,
  };
}
