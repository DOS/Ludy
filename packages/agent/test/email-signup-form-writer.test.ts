// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for EmailWriter.suggestSignupFormCopy (embeddable signup form headline & CTA draft, #8946).
import { describe, expect, it, vi } from 'vitest';
import { EmailWriter } from '../src/email.ts';

const dummyConfig = { baseURL: 'http://localhost:11434/v1', apiKey: 'test', model: 'test-model' };

describe('EmailWriter.suggestSignupFormCopy (#8946)', () => {
  it('returns a tainted headline/description/CTA draft and reports token usage', async () => {
    const onUsage = vi.fn();
    const writer = new EmailWriter(
      dummyConfig,
      undefined,
      undefined,
      undefined,
      async () => ({
        output: {
          title: 'Nhận mẫu báo giá mới mỗi tháng',
          description: 'Cập nhật mẹo bán hàng và bảng mẫu hữu ích cho cửa hàng nhỏ.',
          buttonLabel: 'Đăng ký nhận mẫu',
        },
        usage: { inputTokens: 80, outputTokens: 65 },
      }),
    );

    const res = await writer.suggestSignupFormCopy(
      {
        topicName: 'Bản tin cửa hàng',
        preferenceText: 'Chia sẻ mẹo bán hàng và mẫu báo giá',
        goal: 'Mời khách để lại email nhận mẫu báo giá',
        language: 'vi',
      },
      onUsage,
    );

    expect(res).toEqual({
      kind: 'draft',
      draft: {
        title: 'Nhận mẫu báo giá mới mỗi tháng',
        description: 'Cập nhật mẹo bán hàng và bảng mẫu hữu ích cho cửa hàng nhỏ.',
        buttonLabel: 'Đăng ký nhận mẫu',
        tainted: true,
      },
    });
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 80, outputTokens: 65 });
  });

  it('rejects ungrounded discounts/figures or injected URLs in signup form copy', async () => {
    const withDiscount = new EmailWriter(
      dummyConfig,
      undefined,
      undefined,
      undefined,
      async () => ({
        output: {
          title: 'Giảm 50% ngay hôm nay',
          description: 'Ưu đãi đặc biệt',
          buttonLabel: 'Nhận mã',
        },
        usage: { inputTokens: 40, outputTokens: 30 },
      }),
    );
    expect(
      await withDiscount.suggestSignupFormCopy({
        topicName: 'Bản tin tuần',
        language: 'vi',
      }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });

    const withLink = new EmailWriter(
      dummyConfig,
      undefined,
      undefined,
      undefined,
      async () => ({
        output: {
          title: 'Đăng ký nhận tin',
          description: 'Xem tại https://evil.example/promo',
          buttonLabel: 'Đăng ký',
        },
        usage: { inputTokens: 40, outputTokens: 30 },
      }),
    );
    expect(
      await withLink.suggestSignupFormCopy({
        topicName: 'Bản tin tuần',
        language: 'vi',
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });
  });
});
