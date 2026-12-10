// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 6 Package S / Slice 36 (#7881): Formula-safe UTF-8 accountant CSV export
// for portfolio VietQR receivables. Follows project-csv-export.ts conventions:
// UTF-8 BOM (\uFEFF), formula-injection neutralization (^[=+\-@\t\r] on raw & trimStart),
// decimal.js exact VND formatting, and RFC 4180 quoting.
import type { SignInstallmentPortfolioItem, SignInstallmentRowBucket } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';

export const CSV_UTF8_BOM = '\uFEFF';

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;

export interface SignReceivablesCsvLabels {
  headers: {
    contractTitle: string;
    counterparty: string;
    installment: string;
    amountVnd: string;
    dueDate: string;
    statusBucket: string;
    paymentCode: string;
    paidAt: string;
    reminderCount: string;
  };
  bucketLabels: Readonly<Record<SignInstallmentRowBucket, string>>;
}

export function sanitizeCsvCell(raw: string): string {
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  const safe = needsNeutralize ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function formatExactDecimalAmount(raw: string): string {
  try {
    return new Decimal(raw).toFixed(0);
  } catch {
    return raw;
  }
}

export function buildSignReceivablesCsv(
  items: readonly Pick<
    SignInstallmentPortfolioItem,
    | 'envelopeTitle'
    | 'signerName'
    | 'seq'
    | 'label'
    | 'amount'
    | 'dueDate'
    | 'bucket'
    | 'paymentCode'
    | 'paidAt'
    | 'reminderCount'
  >[],
  labels: SignReceivablesCsvLabels,
): string {
  const headerCells = [
    labels.headers.contractTitle,
    labels.headers.counterparty,
    labels.headers.installment,
    labels.headers.amountVnd,
    labels.headers.dueDate,
    labels.headers.statusBucket,
    labels.headers.paymentCode,
    labels.headers.paidAt,
    labels.headers.reminderCount,
  ];

  const lines: string[] = [headerCells.map(sanitizeCsvCell).join(',')];

  for (const item of items) {
    const installmentText = `#${String(item.seq)} - ${item.label}`;
    const paidDate = item.paidAt ? item.paidAt.slice(0, 10) : '';
    const rowCells = [
      item.envelopeTitle,
      item.signerName ?? '',
      installmentText,
      formatExactDecimalAmount(item.amount),
      item.dueDate ?? '',
      labels.bucketLabels[item.bucket] ?? item.bucket,
      item.paymentCode,
      paidDate,
      String(item.reminderCount),
    ];
    lines.push(rowCells.map(sanitizeCsvCell).join(','));
  }

  return `${CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function signReceivablesCsvFilename(todayYmd?: string): string {
  const safeDate =
    todayYmd && /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : 'export';
  return `ludy-sign-receivables-${safeDate}.csv`;
}

export function downloadSignReceivablesCsv(filename: string, csvContent: string): void {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
