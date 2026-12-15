// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for EmailWriter.draftSequence (3-step SME drip sequence AI drafting, #8770).
import { describe, expect, it, vi } from 'vitest';
import { EmailWriter } from '../src/email.ts';

const dummyConfig = { baseURL: 'http://localhost:11434/v1', apiKey: 'test', model: 'test-model' };

describe('EmailWriter.draftSequence (#8770)', () => {
  it('returns a tainted 3-step SME drip draft and reports token usage', async () => {
    const onUsage = vi.fn();
    const writer = new EmailWriter(
      dummyConfig,
      undefined,
      undefined,
      async () => ({
        output: {
          name: 'Chào mừng khách hàng mới',
          steps: [
            {
              stepOrder: 1,
              delayHours: 0,
              subject: 'Chào mừng bạn đến với {{org_name}}',
              preheader: 'Bắt đầu hành trình cùng chúng tôi',
              blocks: [
                { type: 'heading', level: 2, text: 'Chào {{recipient_name}}', tone: null, promotional: null, label: null, url: null, alt: null, width: null, columns: null, badge: null, title: null, body: null, buttonLabel: null, buttonUrl: null },
                { type: 'text', level: null, text: 'Cảm ơn bạn đã đăng ký bản tin cà phê rang xay.', tone: 'normal', promotional: null, label: null, url: null, alt: null, width: null, columns: null, badge: null, title: null, body: null, buttonLabel: null, buttonUrl: null },
              ],
            },
            {
              stepOrder: 2,
              delayHours: 72,
              subject: 'Cách pha cà phê rang xay ngon tại nhà',
              preheader: 'Hướng dẫn ngắn gọn',
              blocks: [
                { type: 'text', level: null, text: 'Chia sẻ cách pha cà phê rang xay giữ trọn hương vị.', tone: 'normal', promotional: null, label: null, url: null, alt: null, width: null, columns: null, badge: null, title: null, body: null, buttonLabel: null, buttonUrl: null },
              ],
            },
            {
              stepOrder: 3,
              delayHours: 168,
              subject: 'Mời bạn ghé thăm cửa hàng cà phê rang xay',
              preheader: 'Trải nghiệm trực tiếp',
              blocks: [
                { type: 'text', level: null, text: 'Nếu cần tư vấn chọn hạt cà phê rang xay, hãy trả lời email này.', tone: 'normal', promotional: null, label: null, url: null, alt: null, width: null, columns: null, badge: null, title: null, body: null, buttonLabel: null, buttonUrl: null },
              ],
            },
          ],
        },
        usage: { inputTokens: 120, outputTokens: 280 },
      }),
    );

    const res = await writer.draftSequence(
      {
        goal: 'Chào mừng khách mới đăng ký bản tin cà phê rang xay, chia sẻ cách pha và mời ghé cửa hàng.',
        topicName: 'Bản tin cà phê',
        language: 'vi',
      },
      onUsage,
    );

    expect(res.kind).toBe('draft');
    if (res.kind !== 'draft') throw new Error('expected draft');
    expect(res.draft.tainted).toBe(true);
    expect(res.draft.utmCampaign).toBe('chao-mung-khach-hang-moi');
    expect(res.draft.steps).toHaveLength(3);
    expect(res.draft.steps.map((s) => s.delayHours)).toEqual([0, 72, 168]);
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 120, outputTokens: 280 });
  });

  it('rejects ungrounded URLs or unknown merge fields in drafted sequence steps', async () => {
    const writer = new EmailWriter(
      dummyConfig,
      undefined,
      undefined,
      async () => ({
        output: {
          name: 'Chuỗi không hợp lệ',
          steps: [
            {
              stepOrder: 1,
              delayHours: 0,
              subject: 'Chào {{unknown_secret_field}}',
              preheader: '',
              blocks: [
                { type: 'text', level: null, text: 'Xin chào bạn.', tone: 'normal', promotional: null, label: null, url: null, alt: null, width: null, columns: null, badge: null, title: null, body: null, buttonLabel: null, buttonUrl: null },
              ],
            },
          ],
        },
        usage: { inputTokens: 50, outputTokens: 50 },
      }),
    );

    const res = await writer.draftSequence({
      goal: 'Chào mừng khách hàng mới',
      language: 'vi',
    });
    expect(res).toEqual({ kind: 'none', code: 'UNKNOWN_MERGE_FIELD' });
  });
});
