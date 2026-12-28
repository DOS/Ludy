// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained: no imports from outside test/invariant/ besides code under test.
// Regression test ensuring analyzeSignAuditReadiness strictly excludes confidential
// hr_contract and meeting_minutes envelopes even when includeConfidential is true (#13134, #13171).
import { describe, expect, it, vi } from 'vitest';
import type { SignAuditReadinessRequest } from '@ludy/agent';
import type { SignDossierReadinessResult } from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';
import { analyzeSignAuditReadiness, type SignAi } from '../../src/sign-ai.ts';

const COMMERCIAL_ID = '01900000-0000-7000-8000-000000009101';
const HR_ID = '01900000-0000-7000-8000-000000009102';
const MINUTES_ID = '01900000-0000-7000-8000-000000009103';

function makeEnvelope(
  envelopeId: string,
  sourceKind: string,
  title: string,
  readinessStatus: 'ready' | 'incomplete' | 'attention',
) {
  return {
    envelopeId,
    title,
    status: 'completed' as const,
    sealStatus: 'sealed' as const,
    certificateCode: 'CS-TEST-0001',
    sourceKind,
    counterpartyName: 'Partner Co.',
    taxCode: '0312345678',
    contractValue: '10000000',
    formulaTotal: '10000000',
    currency: 'VND',
    sentAt: '2026-04-01T00:00:00.000Z',
    completedAt: '2026-04-02T00:00:00.000Z',
    effectiveDate: '2026-04-02',
    expiryDate: '2026-12-31',
    depositMemo: null,
    depositAmount: null,
    depositCurrency: null,
    hasDepositProof: false,
    kycStatus: 'matched' as const,
    hasChildFollowup: false,
    readinessStatus,
    missingItems: [],
    issues: [],
  };
}

function makeBudget() {
  return {
    take: () => ({ allowed: true as const, release: () => {} }),
  } as unknown as SignAi['budget'];
}

describe('analyzeSignAuditReadiness confidential exclusion (#13134)', () => {
  it('excludes hr_contract and meeting_minutes candidates and recomputes counts when includeConfidential is true', async () => {
    const captured: SignAuditReadinessRequest[] = [];
    const summarizeAuditReadiness = vi.fn(async (req: SignAuditReadinessRequest) => {
      captured.push(req);
      return {
        kind: 'summary' as const,
        code: 'OK' as const,
        summaryText: '1 commercial envelope checked.',
        findings: [],
        droppedCount: 0,
      };
    });

    const readiness: SignDossierReadinessResult = {
      totalMatched: 3,
      truncated: false,
      readyCount: 2,
      incompleteCount: 1,
      attentionCount: 0,
      items: [
        makeEnvelope(COMMERCIAL_ID, 'standalone', 'Hợp đồng dịch vụ Q2', 'incomplete'),
        makeEnvelope(HR_ID, 'hr_contract', 'Hợp đồng lao động mật', 'ready'),
        makeEnvelope(MINUTES_ID, 'meeting_minutes', 'Biên bản họp HĐQT', 'ready'),
      ],
    };

    const res = await analyzeSignAuditReadiness({
      ai: { reader: { summarizeAuditReadiness } as unknown as SignAi['reader'], budget: makeBudget() },
      runtime: {
        query: vi.fn(async (name: string) =>
          name === 'sign.drafter.ai_source' ? { aiStopped: false } : readiness,
        ) as unknown as Pick<Runtime, 'query'>['query'],
      },
      orgId: '01900000-0000-7000-8000-000000000001',
      actor: { type: 'user', userId: '01900000-0000-7000-8000-000000000002', aal: 'aal1' },
      input: { includeConfidential: true, language: 'vi' },
      meter: { admit: async () => {}, record: async () => {} },
    });

    expect(res.ai).toBe('used');
    expect(summarizeAuditReadiness).toHaveBeenCalledTimes(1);
    expect(captured[0]?.candidates.map((c) => c.envelopeId)).toEqual([COMMERCIAL_ID]);
    expect(captured[0]?.totalMatched).toBe(1);
    expect(captured[0]?.readyCount).toBe(0);
    expect(captured[0]?.incompleteCount).toBe(1);
    expect(captured[0]?.attentionCount).toBe(0);
  });

  it('returns ai: empty without invoking the model when only confidential envelopes match', async () => {
    const summarizeAuditReadiness = vi.fn();
    const readiness: SignDossierReadinessResult = {
      totalMatched: 2,
      truncated: false,
      readyCount: 2,
      incompleteCount: 0,
      attentionCount: 0,
      items: [
        makeEnvelope(HR_ID, 'hr_contract', 'Hợp đồng lao động mật', 'ready'),
        makeEnvelope(MINUTES_ID, 'meeting_minutes', 'Biên bản họp HĐQT', 'ready'),
      ],
    };

    const res = await analyzeSignAuditReadiness({
      ai: { reader: { summarizeAuditReadiness } as unknown as SignAi['reader'], budget: makeBudget() },
      runtime: {
        query: vi.fn(async (name: string) =>
          name === 'sign.drafter.ai_source' ? { aiStopped: false } : readiness,
        ) as unknown as Pick<Runtime, 'query'>['query'],
      },
      orgId: '01900000-0000-7000-8000-000000000001',
      actor: { type: 'user', userId: '01900000-0000-7000-8000-000000000002', aal: 'aal1' },
      input: { includeConfidential: true, language: 'vi' },
      meter: { admit: async () => {}, record: async () => {} },
    });

    expect(res.ai).toBe('empty');
    expect(summarizeAuditReadiness).not.toHaveBeenCalled();
  });
});
