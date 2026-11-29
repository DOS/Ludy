// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { proposeIdOcrDraft } from '../src/hr-id-ocr.ts';

describe('proposeIdOcrDraft', () => {
  it('strips stealth/invisible control characters and marks draft as tainted proposal', () => {
    const draft = proposeIdOcrDraft({
      format: 'png',
      documentKind: 'cccd',
      textDetected: true,
      extractedChars: 120,
      displayName: 'Nguyễn\u200B Văn\r\n An\u202E',
      idNumber: '079 095 000 001',
      birthDate: '1995-08-15',
      address: '12 Lê Lợi\uFEFF,\tQuận 1, TP.HCM',
      socialInsuranceNo: '7900000001',
    });

    expect(draft).toEqual({
      format: 'png',
      documentKind: 'cccd',
      displayName: 'Nguyễn Văn An',
      idNumber: '079095000001',
      birthDate: '1995-08-15',
      address: '12 Lê Lợi, Quận 1, TP.HCM',
      socialInsuranceNo: '7900000001',
      textDetected: true,
      extractedChars: 120,
      detectedFieldCount: 5,
      tainted: true,
      draftKind: 'proposal',
      autoSaved: false,
      autonomousDecision: 'none',
    });
  });

  it('drops invalid dates or malformed IDs deterministically', () => {
    const draft = proposeIdOcrDraft({
      format: 'pdf',
      documentKind: 'unknown',
      textDetected: true,
      extractedChars: 42,
      displayName: '  ',
      idNumber: '12345',
      birthDate: '2000-02-30',
      address: null,
      socialInsuranceNo: '999',
    });

    expect(draft.displayName).toBeNull();
    expect(draft.idNumber).toBeNull();
    expect(draft.birthDate).toBeNull();
    expect(draft.socialInsuranceNo).toBeNull();
    expect(draft.detectedFieldCount).toBe(0);
    expect(draft.tainted).toBe(true);
    expect(draft.autoSaved).toBe(false);
  });
});
