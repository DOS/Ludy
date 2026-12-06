// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for eSign Slice 14a (#6955):
//   - maskIdNumberLast4 masking helper
//   - Deterministic AI-off CCCD QR/text parsing + diacritic-folded signer name match/mismatch
//   - Zero raw 9-12 digit CCCD/CMND numbers persisted in findings
//   - 100% backward compatibility when idQrOrText is omitted
import { describe, expect, it } from 'vitest';
import {
  evaluateDeterministicKycAttachment,
  maskIdNumberLast4,
  normalizeFoldedVi,
} from '../src/index.ts';

const VALID_SHA = 'a'.repeat(64);
const SAMPLE_CCCD_QR = '001090012345||NGUYEN VAN A|01011990|Nam|Ha Noi|01012022';

describe('maskIdNumberLast4 (Slice 14a, #6955)', () => {
  it('masks 12-digit CCCD and 9-digit CMND numbers to last 4 digits only', () => {
    expect(maskIdNumberLast4('001090012345')).toBe('********2345');
    expect(maskIdNumberLast4('123456789')).toBe('********6789');
    expect(maskIdNumberLast4('0010-9001-2345')).toBe('********2345');
    expect(maskIdNumberLast4('********2345')).toBe('********2345');
  });

  it('masks all characters when input has fewer than 4 characters', () => {
    expect(maskIdNumberLast4('123')).toBe('***');
    expect(maskIdNumberLast4('9')).toBe('*');
    expect(maskIdNumberLast4('')).toBe('');
  });
});

describe('evaluateDeterministicKycAttachment CCCD QR/text matching (Slice 14a, #6955)', () => {
  it('parses standard CCCD QR, matches diacritic-folded signer name, and never stores raw 12-digit ID', () => {
    const result = evaluateDeterministicKycAttachment({
      fieldLabel: 'Anh CCCD nguoi ky',
      filename: 'cccd-front.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 245_000,
      attachmentSha256: VALID_SHA,
      storedFileSha256: VALID_SHA,
      signerName: 'Nguyễn Văn A',
      obligationCounterpartyName: null,
      idQrOrText: SAMPLE_CCCD_QR,
      inspectState: 'image_metadata_only',
    });

    // Caller-supplied idQrOrText on image_metadata_only stays needs_review until human confirmation.
    expect(result.status).toBe('needs_review');
    expect(result.findings.documentKind).toBe('cccd');
    expect(result.findings.extractedSignerName).toBe('NGUYEN VAN A');
    expect(result.findings.maskedIdNumber).toBe('********2345');
    expect(normalizeFoldedVi('Nguyễn Văn A')).toBe(normalizeFoldedVi('NGUYEN VAN A'));

    const signerCheck = result.findings.deterministicChecks.find((c) => c.category === 'authorized_signer');
    expect(signerCheck?.status).toBe('matched');
    expect(signerCheck?.extractedValue).toBe('NGUYEN VAN A');

    const idCheck = result.findings.deterministicChecks.find((c) => c.category === 'national_id');
    expect(idCheck?.extractedValue).toBe('********2345');

    // Never persist raw 12-digit CCCD anywhere in findings JSON.
    const serialized = JSON.stringify(result.findings);
    expect(serialized).not.toContain('001090012345');
    expect(serialized).toContain('********2345');
  });

  it('flags mismatch when CCCD QR holder name differs from contract signer name', () => {
    const result = evaluateDeterministicKycAttachment({
      fieldLabel: 'Anh CCCD nguoi ky',
      filename: 'cccd-front.png',
      mimeType: 'image/png',
      sizeBytes: 180_000,
      attachmentSha256: VALID_SHA,
      storedFileSha256: VALID_SHA,
      signerName: 'Trần Thị B',
      obligationCounterpartyName: null,
      idQrOrText: SAMPLE_CCCD_QR,
      inspectState: 'image_metadata_only',
    });

    expect(result.status).toBe('mismatch');
    expect(result.findings.documentKind).toBe('cccd');
    expect(result.findings.extractedSignerName).toBe('NGUYEN VAN A');
    expect(result.findings.maskedIdNumber).toBe('********2345');

    const signerCheck = result.findings.deterministicChecks.find((c) => c.category === 'authorized_signer');
    expect(signerCheck?.status).toBe('mismatch');
    expect(signerCheck?.expectedValue).toBe('Trần Thị B');
    expect(signerCheck?.extractedValue).toBe('NGUYEN VAN A');

    const serialized = JSON.stringify(result.findings);
    expect(serialized).not.toContain('001090012345');
  });

  it('preserves 100% backward compatibility when idQrOrText is omitted on image attachment', () => {
    const result = evaluateDeterministicKycAttachment({
      fieldLabel: 'Supporting image',
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 120_000,
      attachmentSha256: VALID_SHA,
      storedFileSha256: VALID_SHA,
      signerName: 'Nguyễn Văn A',
      obligationCounterpartyName: null,
      inspectState: 'image_metadata_only',
    });

    expect(result.status).toBe('needs_review');
    expect(result.findings.extractedSignerName).toBeUndefined();
    expect(result.findings.maskedIdNumber).toBeUndefined();
  });
});
