// SPDX-License-Identifier: AGPL-3.0-only
// Full-text per-page PDF extractor for Contract Vault indexing (#6023, Slice 7c-4).
// Runs inside the isolated crove-extract sandbox with fair water-fill byte budgeting
// across up to 200 pages so later contract clauses are never dropped when early pages are dense.
import { EXTRACT_LIMITS } from '@ludy/extract-contract';

const MiB = 1024 * 1024;
const FULL_VAULT_TEXT_MAX_BYTES = 2 * MiB;

export function waterFillPageBudgets(texts: readonly string[], maxTotalBytes: number): string[] {
  const count = texts.length;
  if (count === 0) return [];
  const byteLengths = texts.map((t) => Buffer.byteLength(t, 'utf8'));
  const totalBytes = byteLengths.reduce((sum, n) => sum + n, 0);
  if (totalBytes <= maxTotalBytes) {
    return [...texts];
  }
  const order = texts.map((_, index) => index).sort((a, b) => (byteLengths[a] ?? 0) - (byteLengths[b] ?? 0));
  const budgets = Array.from({ length: count }, () => 0);
  let remainingBytes = maxTotalBytes;
  let remainingPages = count;
  for (const idx of order) {
    const len = byteLengths[idx] ?? 0;
    const share = Math.floor(remainingBytes / remainingPages);
    if (len <= share) {
      budgets[idx] = len;
      remainingBytes -= len;
    } else {
      budgets[idx] = share;
      remainingBytes -= share;
    }
    remainingPages -= 1;
  }
  return texts.map((t, i) => {
    const capBytes = budgets[i] ?? 0;
    if ((byteLengths[i] ?? 0) <= capBytes) return t;
    return Buffer.from(t, 'utf8').subarray(0, capBytes).toString('utf8').replace(/\uFFFD+$/g, '');
  });
}

export async function extractPdfPagesText(
  bytes: Uint8Array,
): Promise<{ totalPages: number; pages: Array<{ page: number; text: string }> }> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  // Never let pdf.js evaluate code from the document; the process also refuses code generation from strings.
  const pdf = await getDocumentProxy(bytes, { isEvalSupported: false } as Parameters<typeof getDocumentProxy>[1]);
  try {
    const { text, totalPages } = await extractText(pdf, { mergePages: false });
    const rawPages = (Array.isArray(text) ? text : [text]).slice(0, EXTRACT_LIMITS.maxPdfSignPages);
    const normalized = rawPages.map((p) =>
      (p ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().slice(0, EXTRACT_LIMITS.maxTextChars),
    );
    const budgeted = waterFillPageBudgets(normalized, FULL_VAULT_TEXT_MAX_BYTES);
    return {
      totalPages,
      pages: budgeted.map((pageText, i) => ({ page: i + 1, text: pageText })),
    };
  } finally {
    if (typeof pdf.cleanup === 'function') {
      await Promise.resolve(pdf.cleanup()).catch(() => {});
    }
  }
}
