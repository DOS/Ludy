// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for Slice 91 (#8968): visual 8-block SHA-256 fingerprint comparison,
// 3-step offline progress states, and plain-text Verification Receipt generation.

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA256_BLOCK_SIZE = 8;

export interface Sha256BlockComparison {
  readonly index: number;
  readonly computed: string;
  readonly expected: string;
  readonly matched: boolean;
}

export interface Sha256FingerprintComparison {
  readonly matched: boolean;
  readonly blocks: readonly Sha256BlockComparison[];
  readonly firstMismatchIndex: number | null;
}

export type VerifyStepState = 'pending' | 'active' | 'done' | 'error';

export interface VerifyStepStatus {
  readonly pickPdf: VerifyStepState;
  readonly computeHash: VerifyStepState;
  readonly matchCertificate: VerifyStepState;
}

export interface VerifyStepStatusInput {
  readonly hasFile: boolean;
  readonly computing: boolean;
  readonly hasComputedSha256: boolean;
  readonly hasFileError: boolean;
  readonly checking: boolean;
  readonly hasVerdict: boolean;
  readonly verdictMatched: boolean | null;
  readonly hasCheckError: boolean;
}

export interface VerifyProofTextInput {
  readonly locale: 'vi' | 'en';
  readonly matched: boolean;
  readonly documentTitle?: string | null | undefined;
  readonly fileName?: string | null | undefined;
  readonly certificateCode?: string | null | undefined;
  readonly verifiedAt: string;
  readonly completedAt?: string | null | undefined;
  readonly signerCount?: number | null | undefined;
  readonly computedSha256: string;
  readonly expectedSha256?: string | null | undefined;
}

export function normalizeSha256Hex(hash: string | null | undefined): string {
  return (hash ?? '').replace(/\s+/g, '').toLowerCase();
}

// Splits a normalized 64-char SHA-256 hex digest into 8 readable 8-char blocks.
export function splitSha256Blocks(hash: string): string[] {
  const clean = normalizeSha256Hex(hash);
  if (!clean) return [];
  const blocks: string[] = [];
  for (let offset = 0; offset < clean.length; offset += SHA256_BLOCK_SIZE) {
    blocks.push(clean.slice(offset, offset + SHA256_BLOCK_SIZE));
  }
  return blocks;
}

// Compares two SHA-256 hex strings block-by-block (case-insensitive) and locates the first diverging block.
export function compareSha256Fingerprints(computed: string, expected: string): Sha256FingerprintComparison {
  const normComputed = normalizeSha256Hex(computed);
  const normExpected = normalizeSha256Hex(expected);
  const computedBlocks = splitSha256Blocks(normComputed);
  const expectedBlocks = splitSha256Blocks(normExpected);
  const count = Math.max(computedBlocks.length, expectedBlocks.length);

  const blocks: Sha256BlockComparison[] = [];
  let firstMismatchIndex: number | null = null;

  for (let index = 0; index < count; index += 1) {
    const computedBlock = computedBlocks[index] ?? '';
    const expectedBlock = expectedBlocks[index] ?? '';
    const blockMatched = computedBlock.length > 0 && computedBlock === expectedBlock;
    if (!blockMatched && firstMismatchIndex === null) {
      firstMismatchIndex = index;
    }
    blocks.push({
      index,
      computed: computedBlock,
      expected: expectedBlock,
      matched: blockMatched,
    });
  }

  const matched =
    SHA256_HEX_RE.test(normComputed) &&
    SHA256_HEX_RE.test(normExpected) &&
    normComputed === normExpected &&
    firstMismatchIndex === null;

  return {
    matched,
    blocks,
    firstMismatchIndex,
  };
}

// Resolves deterministic 3-step offline verifier progress states:
// 1. Pick PDF locally -> 2. Compute SHA-256 in browser -> 3. Match certificate / JSON.
export function resolveVerifyStepStatus(input: VerifyStepStatusInput): VerifyStepStatus {
  const pickPdf: VerifyStepState = input.hasFileError
    ? 'error'
    : input.hasFile || input.hasComputedSha256
      ? 'done'
      : 'active';

  const computeHash: VerifyStepState = input.hasFileError
    ? 'pending'
    : input.computing
      ? 'active'
      : input.hasComputedSha256
        ? 'done'
        : 'pending';

  let matchCertificate: VerifyStepState = 'pending';
  if (input.hasComputedSha256) {
    if (input.checking) {
      matchCertificate = 'active';
    } else if (input.hasCheckError) {
      matchCertificate = 'error';
    } else if (input.hasVerdict) {
      matchCertificate = input.verdictMatched ? 'done' : 'error';
    } else {
      matchCertificate = 'active';
    }
  }

  return {
    pickPdf,
    computeHash,
    matchCertificate,
  };
}

// Builds a clean, deterministic plain-text Verification Receipt suitable for Zalo, email, or audit folders.
export function buildVerifyProofText(input: VerifyProofTextInput): string {
  const isVi = input.locale === 'vi';
  const normComputed = normalizeSha256Hex(input.computedSha256);
  const normExpected = normalizeSha256Hex(input.expectedSha256);
  const comparison = normComputed && normExpected ? compareSha256Fingerprints(normComputed, normExpected) : null;

  const lines: string[] = [
    isVi ? 'PHIẾU XÁC MINH TOÀN VẸN PDF (LUDY ESIGN)' : 'PDF INTEGRITY VERIFICATION RECEIPT (LUDY ESIGN)',
    isVi
      ? `Kết quả: ${input.matched ? 'HỢP LỆ - Khớp bản niêm phong gốc' : 'KHÔNG KHỚP - Tệp đã thay đổi'}`
      : `Verdict: ${input.matched ? 'VALID - Matches sealed original' : 'MISMATCH - File has been altered'}`,
  ];

  const cleanTitle = input.documentTitle?.trim();
  if (cleanTitle) {
    lines.push(isVi ? `Tài liệu: ${cleanTitle}` : `Document: ${cleanTitle}`);
  }

  const cleanFileName = input.fileName?.trim();
  if (cleanFileName) {
    lines.push(isVi ? `Tệp kiểm tra: ${cleanFileName}` : `Checked file: ${cleanFileName}`);
  }

  const cleanCode = input.certificateCode?.trim().toUpperCase();
  if (cleanCode) {
    lines.push(isVi ? `Mã chứng chỉ: ${cleanCode}` : `Certificate code: ${cleanCode}`);
  }

  if (typeof input.signerCount === 'number' && Number.isFinite(input.signerCount)) {
    lines.push(isVi ? `Số người ký: ${input.signerCount}` : `Signers: ${input.signerCount}`);
  }

  const cleanCompletedAt = input.completedAt?.trim();
  if (cleanCompletedAt) {
    lines.push(isVi ? `Thời điểm niêm phong: ${cleanCompletedAt}` : `Sealed at: ${cleanCompletedAt}`);
  }

  lines.push(isVi ? `Thời điểm kiểm tra: ${input.verifiedAt}` : `Verified at: ${input.verifiedAt}`);

  if (normComputed) {
    lines.push(isVi ? `SHA-256 tính tại máy: ${normComputed}` : `Computed SHA-256: ${normComputed}`);
  }

  if (normExpected) {
    lines.push(isVi ? `SHA-256 niêm phong gốc: ${normExpected}` : `Expected SHA-256: ${normExpected}`);
  }

  if (!input.matched && comparison && comparison.firstMismatchIndex !== null) {
    const blockNumber = comparison.firstMismatchIndex + 1;
    const totalBlocks = comparison.blocks.length;
    lines.push(
      isVi
        ? `Khác biệt đầu tiên: Khối #${blockNumber}/${totalBlocks}`
        : `First divergence: Block #${blockNumber}/${totalBlocks}`,
    );
  }

  lines.push(
    isVi
      ? 'Bảo mật: 0 byte tệp rời trình duyệt (tính SHA-256 ngoại tuyến bằng Web Crypto).'
      : 'Privacy: 0 bytes left your browser (offline Web Crypto SHA-256).',
  );

  return lines.join('\n');
}
