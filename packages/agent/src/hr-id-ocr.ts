// SPDX-License-Identifier: AGPL-3.0-only
// PDPL-safe offline CCCD/BHXH OCR draft sanitizer (#5381 Stage 7D).
// Output is strictly a tainted draft proposal for human review before any DB command runs.
// Makes zero outbound model/network calls and persists zero raw document bytes.
import type { HrIdDocumentKind } from '@ludy/l10n-vn';
import { stripInvisibleFormat } from './injection-guards.ts';

export type HrIdOcrDraftFormat = 'pdf' | 'png' | 'jpeg' | 'webp';

export interface HrIdOcrSandboxPayload {
  format: HrIdOcrDraftFormat;
  documentKind: HrIdDocumentKind;
  textDetected: boolean;
  extractedChars: number;
  displayName: string | null;
  idNumber: string | null;
  birthDate: string | null;
  address: string | null;
  socialInsuranceNo: string | null;
}

export interface HrIdOcrProposalDraft {
  documentKind: HrIdDocumentKind;
  format: HrIdOcrDraftFormat;
  displayName: string | null;
  idNumber: string | null;
  birthDate: string | null;
  address: string | null;
  socialInsuranceNo: string | null;
  textDetected: boolean;
  extractedChars: number;
  detectedFieldCount: number;
  tainted: true;
  draftKind: 'proposal';
  autoSaved: false;
  autonomousDecision: 'none';
}

function cleanSingleLine(value: string | null | undefined, maxLen: number): string | null {
  if (!value) return null;
  const cleaned = stripInvisibleFormat(value)
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : null;
}

function cleanDigits(value: string | null | undefined, pattern: RegExp): string | null {
  if (!value) return null;
  const cleaned = stripInvisibleFormat(value).replace(/\D/g, '');
  return pattern.test(cleaned) ? cleaned : null;
}

function cleanIsoDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = cleanSingleLine(value, 20);
  if (!cleaned || !/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) return null;
  const [y, m, d] = cleaned.split('-').map(Number);
  if (!y || !m || !d) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return cleaned;
}

export function proposeIdOcrDraft(payload: HrIdOcrSandboxPayload): HrIdOcrProposalDraft {
  const displayName = cleanSingleLine(payload.displayName, 200);
  const idNumber = cleanDigits(payload.idNumber, /^(?:\d{9}|\d{12})$/);
  const birthDate = cleanIsoDate(payload.birthDate);
  const address = cleanSingleLine(payload.address, 300);
  const socialInsuranceNo = cleanDigits(payload.socialInsuranceNo, /^\d{10}$/);

  const detectedFieldCount = [displayName, idNumber, birthDate, address, socialInsuranceNo].filter(
    (v) => v !== null,
  ).length;

  return {
    documentKind: payload.documentKind,
    format: payload.format,
    displayName,
    idNumber,
    birthDate,
    address,
    socialInsuranceNo,
    textDetected: payload.textDetected,
    extractedChars: Math.max(0, Math.trunc(payload.extractedChars)),
    detectedFieldCount,
    tainted: true,
    draftKind: 'proposal',
    autoSaved: false,
    autonomousDecision: 'none',
  };
}
