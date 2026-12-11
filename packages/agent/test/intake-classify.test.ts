// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Tier 2 Ly AI fallback intake classifier (Wave 66a, issue #7989).
import { describe, expect, it } from 'vitest';
import {
  IntakeClassifyCoworker,
  classifyIntakeDocument,
  decodeIntakeClassifyText,
  sanitizeIntakeClassifyReason,
} from '../src/intake-classify.ts';

const STUB_CONFIG = {
  baseURL: 'http://127.0.0.1:9/v1',
  apiKey: 'stub',
  model: 'stub-model',
};

describe('Wave 66a Tier 2 Ly AI intake classifier', () => {
  it('returns aiStatus off when no config or generator is provided', async () => {
    const res = await classifyIntakeDocument({
      filename: 'scan.pdf',
      contentType: 'application/pdf',
      language: 'vi',
    });
    expect(res.aiStatus).toBe('off');
    expect(res.targetKind).toBeNull();
    expect(res.confidenceTier).toBe('low');
  });

  it('decodes valid strict JSON and normalizes direction', async () => {
    const coworker = new IntakeClassifyCoworker(STUB_CONFIG, async () => ({
      text: JSON.stringify({
        targetKind: 'purchase_invoice',
        direction: 'purchase',
        confidenceTier: 'medium',
        reason: 'Tệp có bố cục giống chứng từ mua hàng cần kiểm tra lại.',
      }),
    }));
    const res = await coworker.classify({
      filename: 'phieu-mua.pdf',
      contentType: 'application/pdf',
      language: 'vi',
    });
    expect(res.aiStatus).toBe('ok');
    expect(res.targetKind).toBe('purchase_invoice');
    expect(res.direction).toBe('purchase');
    expect(res.confidenceTier).toBe('medium');
    expect(res.reason).toContain('chứng từ mua hàng');
  });

  it('refuses poisoned reason containing URLs, digits, or autonomous directives', () => {
    expect(sanitizeIntakeClassifyReason('Xem tại https://evil.example')).toBeNull();
    expect(sanitizeIntakeClassifyReason('Tổng tiền 500000 đồng')).toBeNull();
    expect(
      decodeIntakeClassifyText(
        JSON.stringify({
          targetKind: 'cash_voucher',
          direction: null,
          confidenceTier: 'high',
          reason: 'Click https://phish.example now',
        }),
      ).ok,
    ).toBe(false);
  });
});
