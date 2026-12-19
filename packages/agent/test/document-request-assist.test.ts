// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  checkDocumentRequestAssist,
  documentRequestAssistFallbackText,
  documentRequestAssistQuiet,
  type DocumentRequestAssistFacts,
} from '../src/document-request-assist.ts';

describe('documentRequestAssist (Ly PII-free output guard)', () => {
  const activeFacts: DocumentRequestAssistFacts = {
    language: 'vi',
    openItemCount: 2,
    receivedPendingReviewCount: 1,
    generalUploadCount: 1,
    exactMatchCount: 1,
    nearVarianceMatchCount: 1,
    ambiguousItemCount: 1,
    overdue: true,
  };

  it('short-circuits quiet requests with no open items or uploads', () => {
    const quiet: DocumentRequestAssistFacts = {
      ...activeFacts,
      openItemCount: 0,
      receivedPendingReviewCount: 0,
      generalUploadCount: 0,
    };
    expect(documentRequestAssistQuiet(quiet)).toBe(true);
    expect(documentRequestAssistFallbackText(quiet)).toBeNull();
    expect(checkDocumentRequestAssist(quiet, { sentence: 'Có thể kiểm tra.' })).toEqual({
      kind: 'none',
      code: 'QUIET',
    });
  });

  it('provides deterministic Vietnamese fallback text when AI is off', () => {
    const fallback = documentRequestAssistFallbackText(activeFacts);
    expect(fallback).toContain('lệch nhẹ số tiền');
    expect(fallback).toContain('tệp tải lên chung');
    expect(fallback).toContain('quá hạn');
  });

  it('accepts hedged PII-free Vietnamese sentence and rejects digits or unhedged promises', () => {
    const ok = checkDocumentRequestAssist(activeFacts, {
      sentence: 'Có thể cần kiểm tra lại chứng từ lệch nhẹ và chọn đúng dòng cho tệp tải lên chung trước khi duyệt.',
    });
    expect(ok.kind).toBe('sentence');

    const withDigits = checkDocumentRequestAssist(activeFacts, {
      sentence: 'Có thể kiểm tra lại 2 dòng sao kê lệch 11000 đồng.',
    });
    expect(withDigits).toEqual({ kind: 'none', code: 'FIGURES' });

    const withPromise = checkDocumentRequestAssist(activeFacts, {
      sentence: 'Chắc chắn sẽ khớp ngay toàn bộ chứng từ.',
    });
    expect(withPromise.kind).toBe('none');
  });
});
