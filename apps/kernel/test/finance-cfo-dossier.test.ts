// SPDX-License-Identifier: AGPL-3.0-only
// Focused unit tests for Wave 33-2 kernel helpers:
// - Zero-PII CFO Flash Report AI facts, kill-switch/cache bypass, fallback states
// - Closing Dossier preview readiness summary, direct extract PDF integrity, and split API/worker relay
import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { AiBudgetExhaustedError } from '@ludy/agent';
import { EXTRACT_LIMITS, type ClosingDossierPdfInput, type ExtractClient } from '@ludy/extract-contract';
import { DomainError, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import type { CfoFlashReportDraft } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  buildCfoFlashPolishFacts,
  buildClosingDossierPreview,
  cfoFlashAi,
  closingDossierFilename,
  enrichCfoFlashDraftWithAi,
  readClosingDossierJobResult,
  renderClosingDossierPdfWithExtract,
  renderClosingDossierPdfWithRelay,
} from '../src/finance-cfo-dossier.ts';

const SAMPLE_HASH = 'a'.repeat(64);
const ORG_ID = '00000000-0000-4000-8000-000000000001';
const ENTITY_ID = '00000000-0000-4000-8000-000000000002';
const USER_ID = '00000000-0000-4000-8000-000000000003';
const JOB_ID = '00000000-0000-4000-8000-000000000004';
const ACTOR: UserActor = { type: 'user', userId: USER_ID, sessionId: 'sess-1' };

function makeDraft(overrides: Partial<CfoFlashReportDraft> = {}): CfoFlashReportDraft {
  return {
    period: '2026-11',
    legalEntityId: ENTITY_ID,
    currency: 'VND',
    status: 'draft',
    requiresHumanApproval: true,
    autoSent: false,
    lines: [
      '1. Doanh thu kỳ 2026-11: 120.000.000 VND.',
      '2. Lợi nhuận ước tính: 35.000.000 VND.',
      '3. Tiền mặt & ngân hàng: 80.000.000 VND.',
      '4. Công nợ: Phải thu 15.000.000 VND / Phải trả 10.000.000 VND (ròng 5.000.000 VND).',
      '5. Thuế phải nộp & đối chiếu: 4.500.000 VND; trạng thái cần rà soát (2 cảnh báo chặn).',
    ],
    text: '1. Doanh thu kỳ 2026-11: 120.000.000 VND.',
    missingSources: [],
    normalizedAmounts: {
      revenue: '120000000',
      estimatedProfit: '35000000',
      cashBalance: '80000000',
      receivables: '15000000',
      payables: '10000000',
      netWorkingDebt: '5000000',
      taxPayable: '4500000',
    },
    aiNote: null,
    payloadSha256: SAMPLE_HASH,
    ...overrides,
  };
}

function makeDossierSource(overrides: Partial<ClosingDossierPdfInput> = {}): ClosingDossierPdfInput {
  return {
    period: '2026-11',
    periodFrom: '2026-11-01',
    periodTo: '2026-11-30',
    lockedThrough: '2026-11-30',
    orgSlug: 'acme-vn',
    legalEntityName: 'Cong ty TNHH ACME',
    legalEntityTaxCode: '0312345678',
    crossAudit: {
      score: 92,
      riskBand: 'low_risk',
      hardBlockers: 0,
      highCount: 1,
      mediumCount: 2,
      lowCount: 3,
    },
    findings: [
      {
        findingKey: 'k1',
        findingCode: 'TAX_CHECK_1',
        disposition: 'accepted',
        explanation: 'Đã đối chiếu hóa đơn.',
        version: 1,
      },
    ],
    receipts: [
      {
        returnKind: 'vat_01_gtgt',
        period: '2026-11',
        receiptNumber: 'GNT-01',
        submittedOn: '2026-12-10',
        fileSha256: SAMPLE_HASH,
      },
    ],
    archiveHashes: [{ label: 'manifest', sha256: SAMPLE_HASH }],
    payloadSha256: SAMPLE_HASH,
    ...overrides,
  };
}

describe('finance-cfo-dossier helpers', () => {
  it('projects strictly zero-PII boolean flags for CFO Flash AI polish', () => {
    const facts = buildCfoFlashPolishFacts(makeDraft());
    expect(facts).toEqual({
      hasRevenue: true,
      hasEstimatedProfit: true,
      hasCashBalance: true,
      hasReceivables: true,
      hasPayables: true,
      hasTaxPayable: true,
      missingSourceCount: 0,
      riskBand: 'needs_review',
      hasHardBlockers: true,
    });
    expect(JSON.stringify(facts)).not.toContain('120000000');
  });

  it('skips AI note when includeAiNote is false', async () => {
    const draftNote = vi.fn();
    const ai = cfoFlashAi({ draftNote }, new DraftBudget());
    const out = await enrichCfoFlashDraftWithAi(ai, ORG_ID, USER_ID, makeDraft(), false);
    expect(out.aiState).toBe('skipped');
    expect(out.aiFallback).toBe(true);
    expect(out.aiNote).toBeNull();
    expect(draftNote).not.toHaveBeenCalled();
  });

  it('falls back deterministically when AI is off or kill-switched and bypasses cache', async () => {
    const draftNote = vi.fn(async () => ({
      kind: 'note' as const,
      note: 'Vui lòng rà soát trước khi gửi.',
    }));
    const liveAi = cfoFlashAi({ draftNote }, new DraftBudget());
    const draft = makeDraft();

    const first = await enrichCfoFlashDraftWithAi(liveAi, ORG_ID, USER_ID, draft, true, () => 1_000);
    expect(first.aiState).toBe('used');
    expect(first.aiFallback).toBe(false);
    expect(draftNote).toHaveBeenCalledTimes(1);

    // Same key hits cache while AI is enabled
    const second = await enrichCfoFlashDraftWithAi(liveAi, ORG_ID, USER_ID, draft, true, () => 2_000);
    expect(second.aiState).toBe('used');
    expect(draftNote).toHaveBeenCalledTimes(1);

    // Kill-switch sets reader: null before calling enrich -> must NEVER read cache
    const stopped = await enrichCfoFlashDraftWithAi(
      { ...liveAi, reader: null },
      ORG_ID,
      USER_ID,
      draft,
      true,
      () => 3_000,
    );
    expect(stopped.aiState).toBe('off');
    expect(stopped.aiFallback).toBe(true);
    expect(stopped.aiNote).toBeTruthy();
    expect(stopped.aiNote).not.toBe(first.aiNote);
  });

  it('falls back cleanly when AI budget is exhausted or rate limit is busy', async () => {
    const draft = makeDraft();
    const budgetAi = cfoFlashAi(
      { draftNote: async () => { throw new AiBudgetExhaustedError('org', null); } },
      new DraftBudget(),
    );
    const budgetOut = await enrichCfoFlashDraftWithAi(budgetAi, ORG_ID, USER_ID, draft, true);
    expect(budgetOut.aiState).toBe('budget');
    expect(budgetOut.aiFallback).toBe(true);
    expect(budgetOut.aiNote).toBeTruthy();

    const busyBudget = {
      take: () => ({ allowed: false as const, retryAfterSeconds: 5, reason: 'busy' as const }),
    } as unknown as DraftBudget;
    const busyAi = cfoFlashAi(
      { draftNote: async () => ({ kind: 'note' as const, note: 'Should not run' }) },
      busyBudget,
    );
    const busyOut = await enrichCfoFlashDraftWithAi(busyAi, ORG_ID, USER_ID, draft, true);
    expect(busyOut.aiState).toBe('busy');
    expect(busyOut.aiFallback).toBe(true);
  });

  it('builds closing dossier readiness preview accurately', () => {
    const readyPreview = buildClosingDossierPreview(makeDossierSource());
    expect(readyPreview.ready).toBe(true);
    expect(readyPreview.explanationCount).toBe(1);
    expect(readyPreview.receiptCount).toBe(1);
    expect(readyPreview.archiveHashCount).toBe(1);

    const blockedPreview = buildClosingDossierPreview(
      makeDossierSource({
        crossAudit: {
          score: 40,
          riskBand: 'high_risk',
          hardBlockers: 2,
          highCount: 1,
          mediumCount: 0,
          lowCount: 0,
        },
      }),
    );
    expect(blockedPreview.ready).toBe(false);
    expect(closingDossierFilename('2026-11')).toBe('bao-cao-khoa-ky-2026-11.pdf');
    expect(closingDossierFilename('../bad')).toBe('bao-cao-khoa-ky-period.pdf');
  });

  it('renders closing dossier PDF via extract client and verifies SHA-256 integrity', async () => {
    const pdfBytes = Buffer.from('%PDF-1.7\nclosing-dossier\n');
    const validSha = createHash('sha256').update(pdfBytes).digest('hex');
    const fakeClient: ExtractClient = {
      extract: vi.fn(async () => ({
        ok: true as const,
        kind: 'closing_dossier_pdf' as const,
        pdfBase64: pdfBytes.toString('base64'),
        sha256: validSha,
        pageCount: 2,
        bytes: pdfBytes.byteLength,
      })),
    };

    const out = await renderClosingDossierPdfWithExtract(fakeClient, makeDossierSource());
    expect(out.status).toBe('ready');
    expect(out.filename).toBe('bao-cao-khoa-ky-2026-11.pdf');
    expect(out.contentType).toBe('application/pdf');
    expect(out.sha256).toBe(validSha);
    expect(out.pageCount).toBe(2);
    expect(out.bytes).toBe(pdfBytes.byteLength);
  });

  it('relays closing dossier PDF through worker job when API has no extract client', async () => {
    const pdfBytes = new Uint8Array(Buffer.from('%PDF-1.7\nworker-relayed\n'));
    const validSha = createHash('sha256').update(pdfBytes).digest('hex');
    const fakeStore = {
      get: vi.fn(async () => ({ bytes: pdfBytes, contentType: 'application/pdf', generation: 'g1' })),
    } as unknown as BlobStore;

    let calls = 0;
    const fakeRuntime = {
      execute: vi.fn(async (_cmd: string, input: { jobId: string; period: string }) => ({
        jobId: input.jobId,
        period: input.period,
      })),
      query: vi.fn(async () => {
        calls += 1;
        if (calls === 1) return { status: 'pending', jobId: JOB_ID, period: '2026-11' };
        return {
          status: 'ready',
          jobId: JOB_ID,
          period: '2026-11',
          storageKey: `tmp/${ORG_ID}/${validSha}`,
          generation: 'g1',
          sha256: validSha,
          pageCount: 2,
          bytes: pdfBytes.byteLength,
          payloadSha256: SAMPLE_HASH,
        };
      }),
    };

    const readyOut = await renderClosingDossierPdfWithRelay(
      { runtime: fakeRuntime, store: fakeStore, waitMs: 500, pollIntervalMs: 5 },
      ORG_ID,
      ACTOR,
      { period: '2026-11' },
    );
    expect(readyOut.status).toBe('ready');
    if (readyOut.status === 'ready') {
      expect(readyOut.sha256).toBe(validSha);
      expect(readyOut.filename).toBe('bao-cao-khoa-ky-2026-11.pdf');
    }

    const pendingRuntime = {
      execute: vi.fn(async (_cmd: string, input: { jobId: string; period: string }) => ({
        jobId: input.jobId,
        period: input.period,
      })),
      query: vi.fn(async () => ({ status: 'pending', jobId: JOB_ID, period: '2026-11' })),
    };
    const pendingOut = await renderClosingDossierPdfWithRelay(
      { runtime: pendingRuntime, store: fakeStore, waitMs: 15, pollIntervalMs: 5 },
      ORG_ID,
      ACTOR,
      { period: '2026-11' },
    );
    expect(pendingOut.status).toBe('pending');

    await expect(
      renderClosingDossierPdfWithRelay(
        { runtime: fakeRuntime, store: undefined },
        ORG_ID,
        ACTOR,
        { period: '2026-11' },
      ),
    ).rejects.toMatchObject({ code: 'CLOSING_DOSSIER_PDF_UNAVAILABLE', status: 503 });

    const failedRuntime = {
      query: vi.fn(async () => ({
        status: 'failed',
        jobId: JOB_ID,
        period: '2026-11',
        errorCode: 'CLOSING_DOSSIER_PDF_BUSY',
      })),
    };
    await expect(
      readClosingDossierJobResult({ runtime: failedRuntime, store: fakeStore }, ORG_ID, ACTOR, JOB_ID),
    ).rejects.toMatchObject({ code: 'CLOSING_DOSSIER_PDF_BUSY', status: 503 });
  });

  it('fails closed on missing extract client, oversized payload, errors, and SHA-256 mismatch', async () => {
    await expect(renderClosingDossierPdfWithExtract(undefined, makeDossierSource())).rejects.toMatchObject({
      code: 'CLOSING_DOSSIER_PDF_UNAVAILABLE',
      status: 503,
    });

    const hugeFindings = Array.from({ length: 1200 }, (_, i) => ({
      findingKey: `k-${i}`,
      findingCode: 'CODE',
      disposition: 'accepted',
      explanation: 'x'.repeat(2000),
      version: 1,
    }));
    const oversizedSource = makeDossierSource({ findings: hugeFindings });
    expect(new TextEncoder().encode(JSON.stringify(oversizedSource)).byteLength).toBeGreaterThan(
      EXTRACT_LIMITS.maxClosingDossierRequestBytes,
    );
    await expect(
      renderClosingDossierPdfWithExtract({ extract: vi.fn() }, oversizedSource),
    ).rejects.toMatchObject({ code: 'CLOSING_DOSSIER_TOO_LARGE', status: 413 });

    const tamperedClient: ExtractClient = {
      extract: async () => ({
        ok: true as const,
        kind: 'closing_dossier_pdf' as const,
        pdfBase64: Buffer.from('%PDF-1.7\ntampered').toString('base64'),
        sha256: 'b'.repeat(64),
        pageCount: 1,
        bytes: 17,
      }),
    };
    await expect(
      renderClosingDossierPdfWithExtract(tamperedClient, makeDossierSource()),
    ).rejects.toMatchObject({ code: 'CLOSING_DOSSIER_PDF_INTEGRITY_MISMATCH', status: 500 });

    const busyClient: ExtractClient = {
      extract: async () => ({ ok: false as const, code: 'busy' as const, message: 'busy' }),
    };
    try {
      await renderClosingDossierPdfWithExtract(busyClient, makeDossierSource());
      throw new Error('expected error');
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).status).toBe(503);
    }
  });
});
