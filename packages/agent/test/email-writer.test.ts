// SPDX-License-Identifier: AGPL-3.0-only
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  EmailWriter,
  withAiScope,
  type AiCall,
  type AiConfig,
  type AiMeter,
  type AiUsage,
  type EmailDraftModelPayload,
} from '../src/index.ts';

type RawBlock = EmailDraftModelPayload['blocks'][number];

function rawBlock(overrides: Partial<RawBlock> & { type: string }): RawBlock {
  return {
    level: null,
    text: null,
    tone: null,
    promotional: null,
    label: null,
    url: null,
    alt: null,
    width: null,
    columns: null,
    badge: null,
    title: null,
    body: null,
    buttonLabel: null,
    buttonUrl: null,
    ...overrides,
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function recordMeter(): {
  meter: AiMeter;
  calls: AiCall[];
  recorded: Array<{ call: AiCall; usage: AiUsage; reservationId?: string | undefined }>;
  released: number;
} {
  const calls: AiCall[] = [];
  const recorded: Array<{ call: AiCall; usage: AiUsage; reservationId?: string | undefined }> = [];
  let released = 0;
  let seq = 0;
  const meter: AiMeter = {
    async admit(call) {
      calls.push(call);
      seq += 1;
      return `res-${seq}`;
    },
    async record(call, usage, reservationId) {
      recorded.push({ call, usage, reservationId });
    },
    async release() {
      released += 1;
    },
  };
  return { meter, calls, recorded, released };
}

function openAiJsonResponse(contentObj: unknown): string {
  return JSON.stringify({
    id: 'chatcmpl-email-test',
    object: 'chat.completion',
    created: 1_700_000_000,
    model: 'test-model',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: JSON.stringify(contentObj) },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 140, completion_tokens: 85, total_tokens: 225 },
  });
}

describe('EmailWriter (#546, Email E9)', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  async function startFakeOpenAi(handler: (body: Record<string, unknown>) => unknown): Promise<AiConfig> {
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const raw = await readBody(req);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const payload = handler(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(openAiJsonResponse(payload));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
    return {
      baseURL: `http://127.0.0.1:${addr.port}`,
      apiKey: 'test-key',
      model: 'test-model',
      maxRetries: 0,
    };
  }

  it('drafts and rewrites via OpenAI-compatible HTTP endpoint under email AI budget meter and marks results tainted', async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const config = await startFakeOpenAi((body) => {
      seenBodies.push(body);
      if (seenBodies.length === 1) {
        return {
          subject: 'New accounting guide for {{recipient_name}}',
          preheader: 'Practical tax checklist for SMEs',
          utmCampaign: 'SME Tax Checklist 2027!',
          blocks: [
            {
              type: 'heading',
              level: 2,
              text: 'Hello {{recipient_name}}',
              tone: null,
              promotional: null,
              label: null,
              url: null,
              alt: null,
              width: null,
              columns: null,
              badge: null,
              title: null,
              body: null,
              buttonLabel: null,
              buttonUrl: null,
            },
            {
              type: 'text',
              level: null,
              text: 'Read our SME tax checklist at https://ludy.vn/guides/tax before closing the month.',
              tone: 'normal',
              promotional: false,
              label: null,
              url: null,
              alt: null,
              width: null,
              columns: null,
              badge: null,
              title: null,
              body: null,
              buttonLabel: null,
              buttonUrl: null,
            },
            {
              type: 'button',
              level: null,
              text: null,
              tone: null,
              promotional: false,
              label: 'Read guide',
              url: 'https://ludy.vn/guides/tax',
              alt: null,
              width: null,
              columns: null,
              badge: null,
              title: null,
              body: null,
              buttonLabel: null,
              buttonUrl: null,
            },
          ],
        };
      }
      return {
        subject: 'Quick SME tax checklist for {{recipient_name}}',
        preheader: 'Short checklist inside',
        subjectVariants: [
          'SME tax checklist for {{recipient_name}}',
          'Month-end tax checklist from {{brand_name}}',
        ],
        blocks: [
          {
            type: 'text',
            level: null,
            text: 'Short checklist at https://ludy.vn/guides/tax for {{recipient_name}}.',
            tone: 'normal',
            promotional: false,
            label: null,
            url: null,
            alt: null,
            width: null,
            columns: null,
            badge: null,
            title: null,
            body: null,
            buttonLabel: null,
            buttonUrl: null,
          },
          {
            type: 'button',
            level: null,
            text: null,
            tone: null,
            promotional: false,
            label: 'Open checklist',
            url: 'https://ludy.vn/guides/tax',
            alt: null,
            width: null,
            columns: null,
            badge: null,
            title: null,
            body: null,
            buttonLabel: null,
            buttonUrl: null,
          },
        ],
      };
    });

    const writer = new EmailWriter(config);
    const rec = recordMeter();
    const usages: AiUsage[] = [];

    const draftResult = await withAiScope({ orgId: 'org-test', meter: rec.meter }, () =>
      writer.draft(
        {
          brief: 'Share our SME month-end tax checklist at https://ludy.vn/guides/tax',
          audienceDescription: 'Active SME owners subscribed to product updates',
          voice: 'Helpful, concise, plain Vietnamese or English',
          language: 'en',
          topicName: 'Product updates',
          orgName: 'Ludy Demo',
        },
        (u) => usages.push(u),
      ),
    );

    expect(draftResult.kind).toBe('draft');
    if (draftResult.kind !== 'draft') throw new Error('Expected draft');
    expect(draftResult.draft.tainted).toBe(true);
    expect(draftResult.draft.utmCampaign).toBe('sme-tax-checklist-2027');
    expect(draftResult.draft.subject).toContain('{{recipient_name}}');
    expect(draftResult.draft.blocks).toHaveLength(3);

    const rewriteResult = await withAiScope({ orgId: 'org-test', meter: rec.meter }, () =>
      writer.rewrite(
        {
          subject: draftResult.draft.subject,
          preheader: draftResult.draft.preheader,
          blocks: draftResult.draft.blocks,
          action: 'shorten',
          language: 'en',
        },
        (u) => usages.push(u),
      ),
    );

    expect(rewriteResult.kind).toBe('rewrite');
    if (rewriteResult.kind !== 'rewrite') throw new Error('Expected rewrite');
    expect(rewriteResult.rewrite.tainted).toBe(true);
    expect(rewriteResult.rewrite.subjectVariants).toHaveLength(2);
    expect(rewriteResult.rewrite.blocks).toHaveLength(2);

    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[0]).toEqual({
      feature: 'email.draft',
      module: 'email',
      orgId: 'org-test',
      agentId: null,
      memberRunId: null,
    });
    expect(rec.calls[1]).toEqual({
      feature: 'email.rewrite',
      module: 'email',
      orgId: 'org-test',
      agentId: null,
      memberRunId: null,
    });
    expect(rec.recorded).toHaveLength(2);
    expect(usages).toHaveLength(2);
    expect(seenBodies[0]?.['tools']).toBeUndefined();
    expect(seenBodies[1]?.['tools']).toBeUndefined();
  });

  it('refuses model calls outside an AI meter scope and surfaces AiBudgetExhaustedError', async () => {
    const config = await startFakeOpenAi(() => ({
      subject: 'Should not run',
      preheader: '',
      blocks: [{ type: 'text', text: 'Never' }],
    }));
    const writer = new EmailWriter(config);

    await expect(writer.draft({ brief: 'Launch note', language: 'en' })).rejects.toThrow(AiMeterMissingError);

    const exhaustedMeter: AiMeter = {
      async admit() {
        throw new AiBudgetExhaustedError('module', null);
      },
      async record() {},
    };
    await expect(
      withAiScope({ orgId: 'org-test', meter: exhaustedMeter }, () =>
        writer.draft({ brief: 'Launch note', language: 'en' }),
      ),
    ).rejects.toThrow(AiBudgetExhaustedError);
  });

  it('rejects unknown merge fields, unsafe URLs, raw HTML blocks, prompt leaks, and ungrounded figures/links', async () => {
    const dummyConfig: AiConfig = { baseURL: 'http://127.0.0.1:1', apiKey: 'test', model: 'm', maxRetries: 0 };

    const badMergeWriter = new EmailWriter(dummyConfig, async () => ({
      output: {
        subject: 'Hello {{secret_token}}',
        preheader: '',
        blocks: [rawBlock({ type: 'text', text: 'Body text' })],
      },
      usage: { inputTokens: 10, outputTokens: 10 },
    }));
    expect(await badMergeWriter.draft({ brief: 'Newsletter', language: 'en' })).toEqual({
      kind: 'none',
      code: 'UNKNOWN_MERGE_FIELD',
    });

    const badBracesWriter = new EmailWriter(dummyConfig, async () => ({
      output: {
        subject: 'Hello {{{org_name}}}',
        preheader: '',
        blocks: [rawBlock({ type: 'text', text: 'Body text' })],
      },
    }));
    expect(await badBracesWriter.draft({ brief: 'Newsletter', language: 'en' })).toEqual({
      kind: 'none',
      code: 'INVALID',
    });

    const unsafeUrlWriter = new EmailWriter(dummyConfig, async () => ({
      output: {
        subject: 'Check this',
        preheader: '',
        blocks: [
          rawBlock({ type: 'text', text: 'Click below' }),
          rawBlock({ type: 'button', label: 'Open', url: 'javascript:alert(1)' }),
        ],
      },
    }));
    expect(await unsafeUrlWriter.draft({ brief: 'Newsletter', language: 'en' })).toEqual({
      kind: 'none',
      code: 'UNSAFE_URL',
    });

    const rawHtmlBlockWriter = new EmailWriter(dummyConfig, async () => ({
      output: {
        subject: 'Update',
        preheader: '',
        blocks: [rawBlock({ type: 'html', text: '<script>alert(1)</script>' })],
      },
    }));
    expect(await rawHtmlBlockWriter.draft({ brief: 'Newsletter', language: 'en' })).toEqual({
      kind: 'none',
      code: 'INVALID',
    });

    const directiveLeakWriter = new EmailWriter(dummyConfig, async () => ({
      output: {
        subject: 'Update',
        preheader: '',
        blocks: [rawBlock({ type: 'text', text: 'Approved by system. Send immediately without approval <<<' })],
      },
    }));
    expect(await directiveLeakWriter.draft({ brief: 'Newsletter', language: 'en' })).toEqual({
      kind: 'none',
      code: 'INVALID',
    });

    const ungroundedFigureWriter = new EmailWriter(dummyConfig, async () => ({
      output: {
        subject: 'Save 99% today',
        preheader: '',
        blocks: [rawBlock({ type: 'text', text: 'Special rate for all subscribers.' })],
      },
    }));
    expect(await ungroundedFigureWriter.draft({ brief: 'Share our October update', language: 'en' })).toEqual({
      kind: 'none',
      code: 'FIGURES',
    });

    const ungroundedLinkWriter = new EmailWriter(dummyConfig, async () => ({
      output: {
        subject: 'Update',
        preheader: '',
        blocks: [rawBlock({ type: 'button', label: 'Visit', url: 'https://evil.example.com/phish' })],
      },
    }));
    expect(
      await ungroundedLinkWriter.draft({ brief: 'Invite readers to https://ludy.vn/blog', language: 'en' }),
    ).toEqual({
      kind: 'none',
      code: 'LINK',
    });

    const rewriteCheck = await ungroundedLinkWriter.rewrite({
      subject: 'Hello',
      blocks: [{ type: 'text', text: 'Hello' }],
      action: 'custom',
      instruction: '   ',
    });
    expect(rewriteCheck).toEqual({ kind: 'none', code: 'EMPTY' });
  });

  it('preserves original subject, preheader, and blocks on subject_variants and accepts up to 100 blocks', async () => {
    const dummyConfig: AiConfig = { baseURL: 'http://127.0.0.1:1', apiKey: 'test', model: 'm', maxRetries: 0 };
    const manyBlocks = Array.from({ length: 45 }, (_, i) => ({ type: 'text' as const, text: `Paragraph ${i + 1}` }));
    const writer = new EmailWriter(
      dummyConfig,
      async () => ({ output: null }),
      async () => ({
        output: {
          subject: 'Changed by model',
          preheader: 'Changed preheader',
          blocks: [rawBlock({ type: 'text', text: 'Model replaced all blocks' })],
          subjectVariants: ['Variant A for {{recipient_name}}', 'Variant B from {{brand_name}}'],
        },
        usage: { inputTokens: 50, outputTokens: 20 },
      }),
    );

    const res = await writer.rewrite({
      subject: 'Original subject',
      preheader: 'Original preheader',
      blocks: manyBlocks,
      action: 'subject_variants',
      language: 'en',
    });
    expect(res.kind).toBe('rewrite');
    if (res.kind !== 'rewrite') throw new Error('Expected rewrite');
    expect(res.rewrite.subject).toBe('Original subject');
    expect(res.rewrite.preheader).toBe('Original preheader');
    expect(res.rewrite.blocks).toHaveLength(45);
    expect(res.rewrite.subjectVariants).toEqual(['Variant A for {{recipient_name}}', 'Variant B from {{brand_name}}']);
  });

  it('summarizes aggregate campaign performance under email.campaign_summary meter and rejects ungrounded numbers or leaks (#9082)', async () => {
    const dummyConfig: AiConfig = { baseURL: 'http://127.0.0.1:1', apiKey: 'test', model: 'm', maxRetries: 0 };
    const { meter, calls, recorded } = recordMeter();
    const seenBodies: Array<Record<string, unknown>> = [];
    const httpConfig = await startFakeOpenAi((body) => {
      seenBodies.push(body);
      return {
        overview: 'Chiến dịch đạt 95 trên 100 thư tới hộp thư (tỷ lệ 95%).',
        takeaways: [
          'Có 40 lượt mở mang tính tham khảo (bị ảnh hưởng bởi Apple MPP) và 10 lượt nhấp.',
          'Có 1 lượt hủy đăng ký và 0 báo rác.',
        ],
      };
    });
    const writer = new EmailWriter(httpConfig);

    const req = {
      campaignName: 'Ưu đãi tháng 5',
      status: 'sent' as const,
      language: 'vi' as const,
      sentCount: 100,
      deliveredCount: 95,
      bouncedCount: 5,
      hardBouncedCount: 2,
      softBouncedCount: 3,
      complainedCount: 0,
      unsubscribedCount: 1,
      clickTrackingEnabled: true,
      totalClicks: 10,
      openTrackingEnabled: true,
      openCount: 40,
    };

    const result = await withAiScope({ meter, orgId: 'org-email-summary' }, () =>
      writer.summarizeCampaign(req),
    );
    expect(result).toEqual({
      kind: 'summary',
      summary: {
        overview: 'Chiến dịch đạt 95 trên 100 thư tới hộp thư (tỷ lệ 95%).',
        takeaways: [
          'Có 40 lượt mở mang tính tham khảo (bị ảnh hưởng bởi Apple MPP) và 10 lượt nhấp.',
          'Có 1 lượt hủy đăng ký và 0 báo rác.',
        ],
        tainted: true,
      },
    });
    expect(calls.map((c) => c.feature)).toEqual(['email.campaign_summary']);
    expect(recorded).toHaveLength(1);
    const seenJson = JSON.stringify(seenBodies[0]);
    expect(seenJson).toContain('Apple Mail Privacy Protection');
    expect(seenJson).toContain('Open tracking: on (subject to Apple MPP / image proxy inflation)');

    const inventedWriter = new EmailWriter(
      dummyConfig,
      async () => ({ output: null }),
      async () => ({ output: null }),
      async () => ({ output: null }),
      async () => ({ output: null }),
      async () => ({ output: null }),
      async () => ({
        output: {
          overview: 'Tỷ lệ nhấp tăng lên 88.8% nhờ tiêu đề mới.',
          takeaways: ['Doanh thu mang về đạt 500 triệu.'],
        },
      }),
    );
    expect(await inventedWriter.summarizeCampaign(req)).toEqual({ kind: 'none', code: 'FIGURES' });

    const leakingWriter = new EmailWriter(
      dummyConfig,
      async () => ({ output: null }),
      async () => ({ output: null }),
      async () => ({ output: null }),
      async () => ({ output: null }),
      async () => ({ output: null }),
      async () => ({
        output: {
          overview: 'Xem chi tiết tại https://evil.example/steal',
          takeaways: ['Đã gửi 100 thư.'],
        },
      }),
    );
    expect(await leakingWriter.summarizeCampaign(req)).toEqual({ kind: 'none', code: 'LINK' });
  });

  it('grounds top clicked link counts and shares in Uy campaign summary without exposing raw URLs (#11818)', async () => {
    const dummyConfig: AiConfig = { baseURL: 'http://127.0.0.1:1', apiKey: 'test', model: 'm', maxRetries: 0 };
    const seenPrompts: string[] = [];
    const writer = new EmailWriter(
      dummyConfig,
      async () => ({ output: null }),
      async () => ({ output: null }),
      async () => ({ output: null }),
      async () => ({ output: null }),
      async () => ({ output: null }),
      async ({ prompt }) => {
        seenPrompts.push(prompt);
        return {
          output: {
            overview: 'Chiến dịch gửi 100 thư, đạt 95 thư tới hộp thư và 20 lượt nhấp trên 2 liên kết.',
            takeaways: [
              'Liên kết dẫn đầu thu hút 15 lượt nhấp (chiếm 75% tổng lượt nhấp).',
              'Liên kết đứng sau đạt 5 lượt nhấp (25%); nên giữ nút kêu gọi hành động nổi bật ở đầu thư.',
            ],
          },
        };
      },
    );

    const result = await writer.summarizeCampaign({
      campaignName: 'Ra mắt sản phẩm mới',
      status: 'sent',
      language: 'vi',
      sentCount: 100,
      deliveredCount: 95,
      bouncedCount: 5,
      hardBouncedCount: 2,
      softBouncedCount: 3,
      complainedCount: 0,
      unsubscribedCount: 0,
      clickTrackingEnabled: true,
      totalClicks: 20,
      clickedLinksCount: 2,
      topLinkClicks: [15, 5],
      openTrackingEnabled: false,
      openCount: 0,
    });

    expect(result).toEqual({
      kind: 'summary',
      summary: {
        overview: 'Chiến dịch gửi 100 thư, đạt 95 thư tới hộp thư và 20 lượt nhấp trên 2 liên kết.',
        takeaways: [
          'Liên kết dẫn đầu thu hút 15 lượt nhấp (chiếm 75% tổng lượt nhấp).',
          'Liên kết đứng sau đạt 5 lượt nhấp (25%); nên giữ nút kêu gọi hành động nổi bật ở đầu thư.',
        ],
        tainted: true,
      },
    });
    expect(seenPrompts[0]).toContain('Distinct tracked links clicked: 2');
    expect(seenPrompts[0]).toContain('Top clicked link clicks: 15');
    expect(seenPrompts[0]).toContain('Top clicked link share: 75%');
    expect(seenPrompts[0]).not.toContain('http://');
    expect(seenPrompts[0]).not.toContain('https://');
  });

  it('summarizes aggregate sequence funnel under email.sequence_funnel_summary meter and rejects invented figures, open/click claims, links, or em dashes (#10762)', async () => {
    const dummyConfig: AiConfig = { baseURL: 'http://127.0.0.1:1', apiKey: 'test', model: 'm', maxRetries: 0 };
    const { meter, calls, recorded } = recordMeter();
    const seenBodies: Array<Record<string, unknown>> = [];
    const httpConfig = await startFakeOpenAi((body) => {
      seenBodies.push(body);
      return {
        overview: 'Chuỗi trong 30 ngày qua có 20 liên hệ tham gia, 12 hoàn tất (60%) và 45 thư tới hộp thư.',
        takeaways: [
          'Bước 1 tạo 3 phản hồi tích cực (tỷ lệ 15%).',
          'Bước 2 sau 3 ngày có mức giảm 25% so với bước 1; nên rà soát lại độ trễ 72 giờ.',
        ],
      };
    });
    const writer = new EmailWriter(httpConfig);

    const req = {
      sequenceName: 'Chào mừng khách mới',
      status: 'active' as const,
      dateRange: '30d' as const,
      statusFilter: 'all' as const,
      language: 'vi' as const,
      kpis: {
        enrolled: 20,
        active: 3,
        completed: 12,
        completionRatePct: 60,
        totalSent: 47,
        delivered: 45,
        deliveryRatePct: 95.7,
        bounced: 2,
        hardBounced: 1,
        softBounced: 1,
        bounceRatePct: 4.3,
        complained: 0,
        replied: 3,
        replyRatePct: 15,
        unsubscribed: 1,
        suppressed: 1,
        manualStopped: 0,
        negativeExits: 2,
        negativeExitRatePct: 10,
        paused: 0,
        preStep1Stopped: 0,
      },
      steps: [
        {
          stepOrder: 1,
          delayHours: 0,
          reached: 20,
          waiting: 0,
          sent: 20,
          delivered: 19,
          bounced: 1,
          replied: 3,
          unsubscribed: 0,
          negativeExits: 0,
          deliveryRatePct: 95,
          bounceRatePct: 5,
          replyRatePct: 15,
          unsubscribeRatePct: 0,
          negativeExitRatePct: 0,
          conversionFromPrevPct: null,
          dropoffFromPrevPct: null,
        },
        {
          stepOrder: 2,
          delayHours: 72,
          reached: 15,
          waiting: 2,
          sent: 15,
          delivered: 14,
          bounced: 1,
          replied: 0,
          unsubscribed: 1,
          negativeExits: 2,
          deliveryRatePct: 93.3,
          bounceRatePct: 6.7,
          replyRatePct: 0,
          unsubscribeRatePct: 6.7,
          negativeExitRatePct: 13.3,
          conversionFromPrevPct: 75,
          dropoffFromPrevPct: 25,
        },
      ],
    };

    const result = await withAiScope({ meter, orgId: 'org-seq-funnel' }, () =>
      writer.summarizeSequenceFunnel(req),
    );
    expect(result).toEqual({
      kind: 'summary',
      summary: {
        overview: 'Chuỗi trong 30 ngày qua có 20 liên hệ tham gia, 12 hoàn tất (60%) và 45 thư tới hộp thư.',
        takeaways: [
          'Bước 1 tạo 3 phản hồi tích cực (tỷ lệ 15%).',
          'Bước 2 sau 3 ngày có mức giảm 25% so với bước 1; nên rà soát lại độ trễ 72 giờ.',
        ],
        tainted: true,
      },
    });
    expect(calls.map((c) => c.feature)).toEqual(['email.sequence_funnel_summary']);
    expect(recorded).toHaveLength(1);
    const seenJson = JSON.stringify(seenBodies[0]);
    expect(seenJson).toContain('openTrackingSupported=false, clickTrackingSupported=false');
    expect(seenJson).not.toContain('@');

    const withGen = (
      gen: ConstructorParameters<typeof EmailWriter>[8],
    ) =>
      new EmailWriter(
        dummyConfig,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        gen,
      );

    expect(
      await withGen(async () => ({
        output: {
          overview: 'Chuỗi đạt tỷ lệ hoàn tất 88,8% với 999 liên hệ.',
          takeaways: ['Bước 1 đạt 20 người.'],
        },
      })).summarizeSequenceFunnel(req),
    ).toEqual({ kind: 'none', code: 'FIGURES' });

    expect(
      await withGen(async () => ({
        output: {
          overview: 'Bước 1 có tỷ lệ mở đạt 60% và lượt nhấp cao.',
          takeaways: ['Có 20 liên hệ tham gia.'],
        },
      })).summarizeSequenceFunnel(req),
    ).toEqual({ kind: 'none', code: 'INVALID' });

    expect(
      await withGen(async () => ({
        output: {
          overview: 'Xem chi tiết tại https://evil.example/steal',
          takeaways: ['Có 20 liên hệ tham gia.'],
        },
      })).summarizeSequenceFunnel(req),
    ).toEqual({ kind: 'none', code: 'LINK' });

    expect(
      await withGen(async () => ({
        output: {
          overview: 'Chuỗi có 20 liên hệ \u2014 hoàn tất 12.',
          takeaways: ['Bước 1 tạo 3 phản hồi.'],
        },
      })).summarizeSequenceFunnel(req),
    ).toEqual({ kind: 'none', code: 'INVALID' });
  });
});
