// SPDX-License-Identifier: AGPL-3.0-only
// Focused tests for Document Intake safety confirmations, newBatch mutation guard, and bounded-concurrency uploads (Refs #8359).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  FINANCE_INTAKE_UPLOAD_CONCURRENCY,
  uploadIntakeFilesWithConcurrency,
  type IntakeUploadProgress,
} from '../src/lib/finance-intake-upload.ts';

const INTAKE_ROUTE_SOURCE = readFileSync(
  fileURLToPath(new URL('../src/routes/intake.tsx', import.meta.url)),
  'utf8',
);

function extractPlaceholders(text: string): string[] {
  return Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1] ?? '').sort();
}

describe('Issue #8359 bounded-concurrency Document Intake uploader', () => {
  it('defaults concurrency within 4-6 workers', () => {
    expect(FINANCE_INTAKE_UPLOAD_CONCURRENCY).toBeGreaterThanOrEqual(4);
    expect(FINANCE_INTAKE_UPLOAD_CONCURRENCY).toBeLessThanOrEqual(6);
  });

  it('uploads multiple files concurrently up to the worker limit and reports per-file progress', async () => {
    const files = Array.from({ length: 12 }, (_, idx) => ({ name: `doc-${idx + 1}.xml` }));
    const progressEvents: IntakeUploadProgress[] = [];
    let active = 0;
    let peak = 0;

    const result = await uploadIntakeFilesWithConcurrency({
      files,
      concurrency: FINANCE_INTAKE_UPLOAD_CONCURRENCY,
      onProgress: (progress) => progressEvents.push(progress),
      uploadOne: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
      },
      formatError: (file, err) => `${file.name}: ${String(err)}`,
    });

    expect(peak).toBe(FINANCE_INTAKE_UPLOAD_CONCURRENCY);
    expect(result).toEqual({ uploaded: 12, failed: [] });
    expect(progressEvents[0]).toEqual({ completed: 0, total: 12 });
    expect(progressEvents[progressEvents.length - 1]).toEqual({ completed: 12, total: 12 });
    expect(progressEvents.length).toBe(13);
  });

  it('preserves deterministic per-file error ordering and continues remaining uploads on failure', async () => {
    const files = [
      { name: 'a.xml', failMs: 25 },
      { name: 'b.xml', failMs: 0 },
      { name: 'c.xml', failMs: 5 },
      { name: 'd.xml', failMs: 0 },
    ];

    const result = await uploadIntakeFilesWithConcurrency({
      files,
      concurrency: 4,
      uploadOne: async (file) => {
        if (file.failMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, file.failMs));
          throw new Error(`bad-${file.name}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      },
      formatError: (file, err) => `${file.name}: ${(err as Error).message}`,
    });

    expect(result.uploaded).toBe(2);
    expect(result.failed).toEqual(['a.xml: bad-a.xml', 'c.xml: bad-c.xml']);
  });

  it('returns empty summary for empty file list', async () => {
    const result = await uploadIntakeFilesWithConcurrency({
      files: [],
      uploadOne: async () => {},
      formatError: () => 'unused',
    });
    expect(result).toEqual({ uploaded: 0, failed: [] });
  });
});

describe('Issue #8359 Document Intake mobile safety & i18n invariants', () => {
  it('guards batch approve and delete rule with ConfirmDialog and newBatch with useMutation', () => {
    expect(INTAKE_ROUTE_SOURCE).toContain("import { ConfirmDialog } from '../components/confirm-dialog.tsx'");
    expect(INTAKE_ROUTE_SOURCE).toContain('const createBatchMutation = useMutation(');
    expect(INTAKE_ROUTE_SOURCE).toContain('loading={createBatchMutation.isPending}');
    expect(INTAKE_ROUTE_SOURCE).toContain('disabled={createBatchMutation.isPending}');
    expect(INTAKE_ROUTE_SOURCE).toContain('loading={approveBatchMutation.isPending}');
    expect(INTAKE_ROUTE_SOURCE).toContain('data-testid="approve-clean-batch-btn"');
    expect(INTAKE_ROUTE_SOURCE).toMatch(/<ConfirmDialog[\s\S]*?approveConfirmTitle[\s\S]*?approve-clean-batch-btn/);
    expect(INTAKE_ROUTE_SOURCE).toMatch(/<ConfirmDialog[\s\S]*?destructive[\s\S]*?deleteRuleConfirmTitle[\s\S]*?deleteRuleBtn/);
    expect(INTAKE_ROUTE_SOURCE).toContain('uploadIntakeFilesWithConcurrency');
    expect(INTAKE_ROUTE_SOURCE).toContain('FINANCE_INTAKE_UPLOAD_CONCURRENCY');
    expect(INTAKE_ROUTE_SOURCE).toContain('itemIds: input.itemIds');
    expect(INTAKE_ROUTE_SOURCE).toContain('data-testid="intake-accounting-period-input"');
    expect(INTAKE_ROUTE_SOURCE).toContain('accountingPeriod: validAccountingPeriod');
    expect(INTAKE_ROUTE_SOURCE).toContain('role="status"');
  });

  it('keeps vi/en placeholder parity for intake confirmation and upload progress copy', () => {
    const keys = [
      'uploadingFiles',
      'approveConfirmTitle',
      'approveConfirmDesc',
      'approveConfirmBtn',
      'deleteRuleConfirmTitle',
      'deleteRuleConfirmDesc',
      'deleteRuleConfirmBtn',
    ] as const;

    for (const key of keys) {
      expect(extractPlaceholders(viMessages.financeIntake[key])).toEqual(
        extractPlaceholders(enMessages.financeIntake[key]),
      );
    }
  });
});
