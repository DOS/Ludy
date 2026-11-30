// SPDX-License-Identifier: AGPL-3.0-only
// The timing and the codes of the e-invoice issue job (#2502, ADR-0044 points 4 and 5): when to ask a provider about a pending invoice next, and when to give up. Pure.

// A status the adapter cannot map stays `pending` until the day ends, then the invoice is `failed` with the code STATUS_UNKNOWN, shown to a person (ADR-0044 point 5).
export const STATUS_DEADLINE_HOURS = 24;

// Seconds to wait before the next question about a pending invoice, by how many times it was asked: seconds at first, then minutes, never more than half an hour, so a day holds
// about fifty questions and one connection is never asked faster than its provider allows.
const DELAYS = [5, 15, 30, 60, 120, 300, 600, 900, 1200, 1800] as const;
export function nextCheckDelaySeconds(attempts: number): number {
  const index = Math.max(0, Math.min(Math.floor(attempts), DELAYS.length - 1));
  return DELAYS[index] ?? 1800;
}

// After a call whose answer was lost the next try waits a minute, then asks the provider by the key before anything is sent again.
export const AMBIGUOUS_RETRY_SECONDS = 60;

// The signed XML of an issued invoice is fetched again after a wait, never on every sweep (the sweep runs each minute): a failed fetch, a connection that stopped working, an adapter
// this deployment has off and a ledger key closed at 1000 calls all set it (#2619 L4). The wait grows with the age of the invoice: a quarter of an hour for the first 6 hours (the
// provider's files are usually ready by then), an hour up to the first day, then 6 hours for as long as it takes. That is about 40 fetches in the first day and 4 a day after, so the 1000
// calls the ledger allows a key last for months, and a deployment that switched an adapter off does not wake the worker for the invoice every minute.
const FILES_RETRY_STEPS = [
  { upToHours: 6, seconds: 900 },
  { upToHours: 24, seconds: 3600 },
] as const;
const FILES_RETRY_LONG_SECONDS = 21_600;
export function filesRetryDelaySeconds(issuedAt: Date | null, now: Date): number {
  // An invoice with no issue time is treated as new: the shortest wait, never none.
  const ageHours = issuedAt === null ? 0 : Math.max(0, (now.getTime() - issuedAt.getTime()) / 3_600_000);
  for (const step of FILES_RETRY_STEPS) if (ageHours < step.upToHours) return step.seconds;
  return FILES_RETRY_LONG_SECONDS;
}

// A call started this long ago may still be in flight (the provider's timeout and a margin) or be retried after a crash: it is not asked about before it is older.
export const IN_FLIGHT_SECONDS = 150;

// Whether the day for a submitted invoice is over.
export function statusDeadlinePassed(submittedAt: Date, now: Date): boolean {
  return now.getTime() - submittedAt.getTime() >= STATUS_DEADLINE_HOURS * 3_600_000;
}

// The codes a draft's `error_code` carries (never a provider's own text).
export const EINVOICE_ERROR_CODES = {
  providerNotReady: 'PROVIDER_NOT_READY',
  taxCodeNeeded: 'TAX_CODE_NEEDED',
  sellerTaxCodeChanged: 'SELLER_TAX_CODE_CHANGED',
  sellerNameChanged: 'SELLER_NAME_CHANGED',
  draftMismatch: 'DRAFT_MISMATCH',
  credentials: 'CREDENTIALS',
  providerUnavailable: 'PROVIDER_UNAVAILABLE',
  statusUnknown: 'STATUS_UNKNOWN',
  rejectedInvalidData: 'REJECTED_INVALID_DATA',
  rejectedSeriesUnknown: 'REJECTED_SERIES_UNKNOWN',
  rejectedByTaxAuthority: 'REJECTED_BY_TAX_AUTHORITY',
  rejectedByProvider: 'REJECTED_BY_PROVIDER',
} as const;

// The error code of a rejection the provider reported.
export function rejectionCode(code: 'invalid_data' | 'series_unknown' | 'rejected_by_tax_authority' | 'provider_refused'): string {
  switch (code) {
    case 'invalid_data':
      return EINVOICE_ERROR_CODES.rejectedInvalidData;
    case 'series_unknown':
      return EINVOICE_ERROR_CODES.rejectedSeriesUnknown;
    case 'rejected_by_tax_authority':
      return EINVOICE_ERROR_CODES.rejectedByTaxAuthority;
    case 'provider_refused':
      return EINVOICE_ERROR_CODES.rejectedByProvider;
  }
}
