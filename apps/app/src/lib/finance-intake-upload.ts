// SPDX-License-Identifier: AGPL-3.0-only
// Bounded-concurrency multi-file upload helper for Document Intake (Refs #8359).
// Kept free of React and API clients so unit tests run cleanly in Node.
import { eachLimited } from './intake.ts';

// Matches the server's default per-user /api/files upload concurrency cap (4) while staying in the 4-6 worker range.
export const FINANCE_INTAKE_UPLOAD_CONCURRENCY = 4;

export interface IntakeUploadProgress {
  completed: number;
  total: number;
}

export interface IntakeUploadBatchResult {
  uploaded: number;
  failed: string[];
}

export async function uploadIntakeFilesWithConcurrency<TFile>(options: {
  files: readonly TFile[];
  concurrency?: number | undefined;
  uploadOne: (file: TFile) => Promise<void>;
  formatError: (file: TFile, err: unknown) => string;
  onProgress?: ((progress: IntakeUploadProgress) => void) | undefined;
}): Promise<IntakeUploadBatchResult> {
  const { files, uploadOne, formatError, onProgress } = options;
  const total = files.length;
  if (total === 0) {
    return { uploaded: 0, failed: [] };
  }

  const rawConcurrency = options.concurrency ?? FINANCE_INTAKE_UPLOAD_CONCURRENCY;
  const safeConcurrency = Number.isFinite(rawConcurrency)
    ? Math.floor(rawConcurrency)
    : FINANCE_INTAKE_UPLOAD_CONCURRENCY;
  const limit = Math.max(1, Math.min(safeConcurrency, total));
  const indexed = files.map((file, index) => ({ file, index }));
  const errors: (string | null)[] = Array.from({ length: total }, () => null);
  let uploaded = 0;
  let completed = 0;

  onProgress?.({ completed: 0, total });

  await eachLimited(indexed, limit, async ({ file, index }) => {
    try {
      await uploadOne(file);
      uploaded += 1;
    } catch (err) {
      errors[index] = formatError(file, err);
    } finally {
      completed += 1;
      onProgress?.({ completed, total });
    }
  });

  const failed = errors.filter((entry): entry is string => entry !== null);
  return { uploaded, failed };
}
