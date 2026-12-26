// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Dy's zero-PII grounded "Hàng đã về" restock waitlist email drafter (#12849, Wave I5).
import { describe, expect, it } from 'vitest';
import {
  buildRestockWaitlistNoticePrompt,
  draftRestockWaitlistNoticeWithDy,
  validateRestockWaitlistNoticeDraft,
  withAiScope,
  type AiConfig,
  type AiMeter,
  type RestockNoticeAiDraftInput,
} from '../src/index.ts';

const CONFIG: AiConfig = { baseURL: 'http://127.0.0.1:9', apiKey: 'test', model: 'test-model' };
const ZERO_USAGE = { inputTokens: 10, outputTokens: 20, totalTokens: 30 };

const SAMPLE_INPUT: RestockNoticeAiDraftInput = {
  language: 'vi',
  orgName: 'Cửa hàng Minh Anh',
  itemTitle: 'Combo Cà Phê Phin',
  effectivePrice: '199000',
  currency: 'VND',
  remainingQuantity: 10,
};

describe('crm.restock_waitlist_notice_draft (Dy back-in-stock drafter, #12849)', () => {
  it('builds a zero-PII fenced prompt grounded on item title and effective price', () => {
    const prompt = buildRestockWaitlistNoticePrompt(SAMPLE_INPUT);
    expect(prompt.system).toContain('trust=external_untrusted');
    expect(prompt.prompt).toContain('Combo Cà Phê Phin');
    expect(prompt.prompt).toContain('199000');
  });

  it('accepts grounded draft with trusted figures and marks tainted: true', () => {
    const res = validateRestockWaitlistNoticeDraft(
      {
        subject: 'Hàng đã về: Combo Cà Phê Phin',
        bodyText: 'Sản phẩm Combo Cà Phê Phin từ Cửa hàng Minh Anh đã mở bán lại với giá 199000 VND (còn 10 suất).',
      },
      SAMPLE_INPUT,
    );
    expect(res.kind).toBe('ok');
    if (res.kind === 'ok') {
      expect(res.draft.tainted).toBe(true);
    }
  });

  it('refuses invented discounts, links, or injection payloads', () => {
    const inventedDiscount = validateRestockWaitlistNoticeDraft(
      {
        subject: 'Hàng đã về giảm còn 120000 VND',
        bodyText: 'Combo Cà Phê Phin chỉ còn 120000 VND hôm nay.',
      },
      SAMPLE_INPUT,
    );
    expect(inventedDiscount).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    const hallucinatedQuantity = validateRestockWaitlistNoticeDraft(
      {
        subject: 'Hàng đã về: Combo Cà Phê Phin',
        bodyText: 'Combo Cà Phê Phin giá 199000 VND, còn 999 suất.',
      },
      SAMPLE_INPUT,
    );
    expect(hallucinatedQuantity).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    const externalUrl = validateRestockWaitlistNoticeDraft(
      {
        subject: 'Hàng đã về: Combo Cà Phê Phin',
        bodyText: 'Đặt ngay tại https://phish.example với giá 199000 VND.',
      },
      SAMPLE_INPUT,
    );
    expect(externalUrl).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
  });

  it('meters calls under crm.restock_waitlist_notice_draft', async () => {
    let meteredFeature = '';
    const meter: AiMeter = {
      admit: async (call) => {
        meteredFeature = call.feature;
      },
      record: async () => {},
      release: async () => {},
    };
    const res = await withAiScope({ orgId: 'org-test', meter }, () =>
      draftRestockWaitlistNoticeWithDy(CONFIG, SAMPLE_INPUT, {
        generator: async () => ({
          output: {
            subject: 'Hàng đã về: Combo Cà Phê Phin',
            bodyText: 'Sản phẩm Combo Cà Phê Phin đã có hàng trở lại với giá 199000 VND.',
          },
          usage: ZERO_USAGE,
        }),
      }),
    );
    expect(res.kind).toBe('ok');
    expect(meteredFeature).toBe('crm.restock_waitlist_notice_draft');
  });
});
