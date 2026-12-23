// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 39B / Slice 113 (#12007): browser download wrapper for Contract Renewal Register CSV
// and RFC 5545 Calendar (.ics) export. Reuses pure deterministic formatters from packages/sign.
import type { SignObligationRenewalListItem } from '@ludy/kernel-contract';
import {
  buildRenewalCalendarIcs,
  buildRenewalRegisterCsv,
  countRenewalCalendarIcsEvents,
  filterExportableRenewalItems,
  renewalCalendarIcsFilename,
  renewalRegisterCsvFilename,
  type RenewalExportItem,
  type RenewalExportLocale,
} from '../../../../packages/sign/src/renewal-export.ts';

export interface RenewalExportDownloadResult {
  ok: boolean;
  exportedCount: number;
  excludedConfidentialCount: number;
}

export function toRenewalExportItems(
  renewals: readonly SignObligationRenewalListItem[] | null | undefined,
): RenewalExportItem[] {
  return (renewals ?? []).map((item) => ({
    envelopeId: item.envelope.id,
    envelopeTitle: item.envelope.title,
    envelopeStatus: item.envelope.status,
    sourceKind: item.envelope.sourceKind,
    obligationStatus: item.obligation.status,
    supersededByEnvelopeId: item.obligation.supersededByEnvelopeId,
    counterpartyName: item.obligation.counterpartyName,
    effectiveDate: item.obligation.effectiveDate,
    expiryDate: item.obligation.expiryDate,
    renewalNoticeDate: item.renewalNoticeDate,
    renewalNoticeDays: item.obligation.renewalNoticeDays,
    autoRenew: item.obligation.autoRenew,
    contractValue: item.obligation.contractValue,
    currency: item.obligation.currency,
    pendingObligationCount: item.pendingObligationCount,
    overdueObligationCount: item.overdueObligationCount,
    nextObligationDueDate: item.nextObligationDueDate,
  }));
}

export function summarizeRenewalExportScope(
  renewals: readonly SignObligationRenewalListItem[] | null | undefined,
): {
  exportableCount: number;
  icsEventCount: number;
  excludedConfidentialCount: number;
} {
  const mapped = toRenewalExportItems(renewals);
  const filtered = filterExportableRenewalItems(mapped);
  const icsEventCount = countRenewalCalendarIcsEvents(mapped);
  return {
    exportableCount: filtered.items.length,
    icsEventCount,
    excludedConfidentialCount: filtered.excludedConfidentialCount,
  };
}

function triggerBrowserFileDownload(filename: string, content: string, mimeType: string): boolean {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }
  const blob = new Blob([content], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    document.body.removeChild(anchor);
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } else {
      URL.revokeObjectURL(objectUrl);
    }
  }
  return true;
}

export function downloadRenewalRegisterCsv(
  renewals: readonly SignObligationRenewalListItem[] | null | undefined,
  options: { locale: RenewalExportLocale; todayYmd?: string | undefined },
): RenewalExportDownloadResult {
  const mapped = toRenewalExportItems(renewals);
  const filtered = filterExportableRenewalItems(mapped);
  if (filtered.items.length === 0) {
    return {
      ok: false,
      exportedCount: 0,
      excludedConfidentialCount: filtered.excludedConfidentialCount,
    };
  }
  const csv = buildRenewalRegisterCsv(mapped, { locale: options.locale });
  const filename = renewalRegisterCsvFilename(options.todayYmd);
  const ok = triggerBrowserFileDownload(filename, csv, 'text/csv;charset=utf-8');
  return {
    ok,
    exportedCount: filtered.items.length,
    excludedConfidentialCount: filtered.excludedConfidentialCount,
  };
}

export function downloadRenewalCalendarIcs(
  renewals: readonly SignObligationRenewalListItem[] | null | undefined,
  options: { locale: RenewalExportLocale; todayYmd?: string | undefined; now?: Date | undefined },
): RenewalExportDownloadResult {
  const mapped = toRenewalExportItems(renewals);
  const filtered = filterExportableRenewalItems(mapped);
  const eventCount = countRenewalCalendarIcsEvents(mapped);
  if (eventCount === 0) {
    return {
      ok: false,
      exportedCount: 0,
      excludedConfidentialCount: filtered.excludedConfidentialCount,
    };
  }
  const ics = buildRenewalCalendarIcs(mapped, {
    locale: options.locale,
    now: options.now,
  });
  const filename = renewalCalendarIcsFilename(options.todayYmd);
  const ok = triggerBrowserFileDownload(filename, ics, 'text/calendar;charset=utf-8');
  return {
    ok,
    exportedCount: eventCount,
    excludedConfidentialCount: filtered.excludedConfidentialCount,
  };
}
