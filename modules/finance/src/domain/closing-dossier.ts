// SPDX-License-Identifier: AGPL-3.0-only
// Pure canonical payload builder & SHA-256 checksum for the locked-period Vietnamese monthly
// closing PDF dossier ("Báo cáo khóa kỳ tháng", #13401).
// Ensures deterministic ordering so identical locked-period inputs always yield the exact same
// payloadSha256 (and byte-identical PDF when rendered by apps/extract closing_dossier_pdf).
import { createHash } from 'node:crypto';
import type { ClosingDossierPdfInput } from '@ludy/extract-contract';

export interface ClosingDossierFindingInput {
  readonly findingKey: string;
  readonly findingCode: string;
  readonly disposition: string;
  readonly explanation: string;
  readonly version: number;
}

export interface ClosingDossierReceiptInput {
  readonly returnKind: string;
  readonly period: string;
  readonly receiptNumber: string | null;
  readonly submittedOn: string | null;
  readonly fileSha256: string;
}

export interface ClosingDossierArchiveHashInput {
  readonly label: string;
  readonly sha256: string;
}

export interface ClosingDossierBuildInput {
  readonly period: string;
  readonly periodFrom: string;
  readonly periodTo: string;
  readonly lockedThrough: string;
  readonly orgSlug: string;
  readonly legalEntityName: string;
  readonly legalEntityTaxCode: string | null;
  readonly crossAudit: {
    readonly score: number;
    readonly riskBand: string;
    readonly hardBlockers: number;
    readonly highCount: number;
    readonly mediumCount: number;
    readonly lowCount: number;
  };
  readonly findings: ReadonlyArray<ClosingDossierFindingInput>;
  readonly receipts: ReadonlyArray<ClosingDossierReceiptInput>;
  readonly archiveHashes: ReadonlyArray<ClosingDossierArchiveHashInput>;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function computeClosingDossierPayloadSha256(payload: Omit<ClosingDossierPdfInput, 'payloadSha256'>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function buildClosingDossierPayload(input: ClosingDossierBuildInput): ClosingDossierPdfInput {
  const findings = [...input.findings]
    .sort((a, b) => cmp(a.findingCode, b.findingCode) || cmp(a.findingKey, b.findingKey) || a.version - b.version)
    .slice(0, 200)
    .map((f) => ({
      findingKey: f.findingKey.slice(0, 120),
      findingCode: f.findingCode.slice(0, 80),
      disposition: f.disposition.slice(0, 60),
      explanation: f.explanation.slice(0, 1000),
      version: f.version,
    }));

  const receipts = [...input.receipts]
    .sort(
      (a, b) =>
        cmp(a.period, b.period) ||
        cmp(a.returnKind, b.returnKind) ||
        cmp(a.fileSha256.toLowerCase(), b.fileSha256.toLowerCase()),
    )
    .slice(0, 100)
    .map((r) => ({
      returnKind: r.returnKind.slice(0, 80),
      period: r.period.slice(0, 20),
      receiptNumber: r.receiptNumber ? r.receiptNumber.slice(0, 120) : null,
      submittedOn: r.submittedOn ? r.submittedOn.slice(0, 20) : null,
      fileSha256: r.fileSha256.toLowerCase(),
    }));

  const archiveHashes = [...input.archiveHashes]
    .sort((a, b) => cmp(a.label, b.label) || cmp(a.sha256.toLowerCase(), b.sha256.toLowerCase()))
    .slice(0, 50)
    .map((h) => ({
      label: h.label.slice(0, 120),
      sha256: h.sha256.toLowerCase(),
    }));

  const base: Omit<ClosingDossierPdfInput, 'payloadSha256'> = {
    period: input.period,
    periodFrom: input.periodFrom,
    periodTo: input.periodTo,
    lockedThrough: input.lockedThrough,
    orgSlug: input.orgSlug.slice(0, 120),
    legalEntityName: input.legalEntityName.slice(0, 240),
    legalEntityTaxCode: input.legalEntityTaxCode ? input.legalEntityTaxCode.slice(0, 40) : null,
    crossAudit: {
      score: Math.max(0, Math.min(100, Math.trunc(input.crossAudit.score))),
      riskBand: input.crossAudit.riskBand.slice(0, 40),
      hardBlockers: Math.max(0, Math.trunc(input.crossAudit.hardBlockers)),
      highCount: Math.max(0, Math.trunc(input.crossAudit.highCount)),
      mediumCount: Math.max(0, Math.trunc(input.crossAudit.mediumCount)),
      lowCount: Math.max(0, Math.trunc(input.crossAudit.lowCount)),
    },
    findings,
    receipts,
    archiveHashes,
  };

  return {
    ...base,
    payloadSha256: computeClosingDossierPayloadSha256(base),
  };
}
