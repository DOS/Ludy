// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain engine for issue #8645 (RISK-2, Refs #8572):
// Deterministic evidence snapshot canonicalization, SHA-256 fingerprinting, and read-time
// auto-reopen state resolution for append-only tax risk explanations.
// Explanations NEVER suppress hardBlocker or inflate the raw 0-100 Tax Risk Score.
import { createHash } from 'node:crypto';
import { money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';
import type { TaxRiskAuditReport, TaxRiskFinding } from './tax-risk-audit.ts';

export const TAX_RISK_EXPLANATION_DISPOSITIONS = [
  'explained',
  'accepted_risk',
  'remediation_planned',
] as const;
export type TaxRiskExplanationDisposition = (typeof TAX_RISK_EXPLANATION_DISPOSITIONS)[number];

export const TAX_RISK_EXPLANATION_STATES = ['unexplained', 'explained', 'reopened'] as const;
export type TaxRiskExplanationState = (typeof TAX_RISK_EXPLANATION_STATES)[number];

export type TaxRiskEvidenceMetricValue = string | number | boolean | null;

export interface TaxRiskEvidenceSnapshot {
  code: string;
  count: number;
  amount: string | null;
  metrics: Record<string, TaxRiskEvidenceMetricValue>;
}

export interface TaxRiskExplanationLatest {
  findingKey: string;
  version: number;
  disposition: TaxRiskExplanationDisposition;
  evidenceFingerprint: string;
  evidenceSnapshot: TaxRiskEvidenceSnapshot;
  createdAt: string;
}

export function taxRiskFindingKey(finding: Pick<TaxRiskFinding, 'pair' | 'code'>): string {
  return `${finding.pair}:${finding.code}`;
}

export function buildTaxRiskEvidenceSnapshot(finding: TaxRiskFinding): TaxRiskEvidenceSnapshot {
  return {
    code: finding.code,
    count: finding.count,
    amount: finding.amount === null ? null : canonical(money(finding.amount)),
    metrics: {
      hardBlocker: finding.hardBlocker,
      pair: finding.pair,
      severity: finding.severity,
    },
  };
}

export function canonicalizeTaxRiskEvidenceSnapshot(snapshot: TaxRiskEvidenceSnapshot): string {
  const sortedMetrics: Record<string, TaxRiskEvidenceMetricValue> = {};
  for (const key of Object.keys(snapshot.metrics).sort()) {
    const value = snapshot.metrics[key];
    if (value !== undefined) {
      sortedMetrics[key] = value;
    }
  }
  return JSON.stringify({
    code: snapshot.code,
    count: snapshot.count,
    amount: snapshot.amount,
    metrics: sortedMetrics,
  });
}

export function computeTaxRiskEvidenceFingerprint(snapshot: TaxRiskEvidenceSnapshot): string {
  return createHash('sha256').update(canonicalizeTaxRiskEvidenceSnapshot(snapshot), 'utf8').digest('hex');
}

export function parseTaxRiskEvidenceSnapshot(raw: unknown): TaxRiskEvidenceSnapshot {
  const parsed = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { code: '', count: 0, amount: null, metrics: {} };
  }
  const rec = parsed as Record<string, unknown>;
  const rawMetrics =
    rec['metrics'] !== null && typeof rec['metrics'] === 'object' && !Array.isArray(rec['metrics'])
      ? (rec['metrics'] as Record<string, unknown>)
      : {};
  const metrics: Record<string, TaxRiskEvidenceMetricValue> = {};
  for (const [k, v] of Object.entries(rawMetrics)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) {
      metrics[k] = v;
    }
  }
  return {
    code: typeof rec['code'] === 'string' ? rec['code'] : '',
    count: typeof rec['count'] === 'number' && Number.isFinite(rec['count']) ? rec['count'] : 0,
    amount: typeof rec['amount'] === 'string' ? rec['amount'] : null,
    metrics,
  };
}

// Joins the latest explanation per finding_key into a deterministic TaxRiskAuditReport.
// Strictly preserves score, riskBand, counts, and hardBlocker on every finding.
export function attachTaxRiskExplanations(
  report: TaxRiskAuditReport,
  latestByKey: ReadonlyMap<string, TaxRiskExplanationLatest>,
): TaxRiskAuditReport {
  let explainedCount = 0;
  let reopenedCount = 0;

  const enrichFinding = (finding: TaxRiskFinding): TaxRiskFinding => {
    const findingKey = taxRiskFindingKey(finding);
    const currentSnapshot = buildTaxRiskEvidenceSnapshot(finding);
    const currentFingerprint = computeTaxRiskEvidenceFingerprint(currentSnapshot);
    const latest = latestByKey.get(findingKey);

    if (!latest) {
      return {
        ...finding,
        findingKey,
        explanationState: 'unexplained',
        latestDisposition: null,
        latestVersion: null,
        latestRecordedAt: null,
        previousSnapshot: null,
        currentSnapshot,
        currentFingerprint,
      };
    }

    const matches = latest.evidenceFingerprint.toLowerCase() === currentFingerprint;
    const explanationState: TaxRiskExplanationState = matches ? 'explained' : 'reopened';
    if (matches) explainedCount += 1;
    else reopenedCount += 1;

    return {
      ...finding,
      findingKey,
      explanationState,
      latestDisposition: latest.disposition,
      latestVersion: latest.version,
      latestRecordedAt: latest.createdAt,
      previousSnapshot: latest.evidenceSnapshot,
      currentSnapshot,
      currentFingerprint,
    };
  };

  const pairs = report.pairs.map((pair) => ({
    ...pair,
    findings: pair.findings.map(enrichFinding),
  }));
  const findings = pairs.flatMap((pair) => pair.findings);

  return {
    ...report,
    pairs,
    findings,
    explainedCount,
    reopenedCount,
  };
}
