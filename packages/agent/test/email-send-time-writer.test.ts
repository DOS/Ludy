// SPDX-License-Identifier: AGPL-3.0-only
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AiMeterMissingError,
  EmailWriter,
  withAiScope,
  type AiCall,
  type AiMeter,
  type AiUsage,
  type EmailSendTimeExplainRequest,
} from '../src/index.ts';

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function openAiJsonResponse(contentObj: unknown): string {
  return JSON.stringify({
    id: 'chatcmpl-send-time-test',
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
    usage: { prompt_tokens: 90, completion_tokens: 45, total_tokens: 135 },
  });
}

function recordMeter(): {
  meter: AiMeter;
  calls: AiCall[];
  recorded: Array<{ call: AiCall; usage: AiUsage }>;
} {
  const calls: AiCall[] = [];
  const recorded: Array<{ call: AiCall; usage: AiUsage }> = [];
  const meter: AiMeter = {
    async admit(call) {
      calls.push(call);
      return `res-${calls.length}`;
    },
    async record(call, usage) {
      recorded.push({ call, usage });
    },
    async release() {},
  };
  return { meter, calls, recorded };
}

const SAMPLE_REQUEST: EmailSendTimeExplainRequest = {
  language: 'vi',
  source: 'history',
  fallbackReason: null,
  weekday: 4,
  hour: 20,
  slotClicks: 12,
  slotReplies: 4,
  totalDelivered: 45,
  totalClicks: 15,
  totalReplies: 5,
  windowDays: 90,
  minDelivered: 20,
  minEngagement: 3,
  plainExplanation:
    'Khách của bạn hay bấm và trả lời vào lúc 20:00 thứ Năm (12 lượt bấm, 4 phản hồi từ 45 email gửi thành công trong 90 ngày qua).',
};

describe('EmailWriter.rephraseSendTimeExplanation (#9835)', () => {
  let server: ReturnType<typeof createServer> | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
  });

  it('meters through email.send_time_explain inside withAiScope and refuses unmetered calls', async () => {
    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      await readBody(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        openAiJsonResponse({
          explanation:
            'Khách hàng hay bấm và trả lời nhất vào 20:00 thứ Năm với 12 lượt bấm và 4 phản hồi từ 45 email trong 90 ngày qua.',
        }),
      );
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP port');

    const writer = new EmailWriter({
      baseURL: `http://127.0.0.1:${addr.port}`,
      apiKey: 'test-key',
      model: 'test-model',
      maxRetries: 0,
    });

    await expect(writer.rephraseSendTimeExplanation(SAMPLE_REQUEST)).rejects.toBeInstanceOf(AiMeterMissingError);

    const rec = recordMeter();
    const result = await withAiScope({ orgId: 'org-1', meter: rec.meter }, () =>
      writer.rephraseSendTimeExplanation(SAMPLE_REQUEST),
    );

    expect(result.kind).toBe('explanation');
    if (result.kind === 'explanation') {
      expect(result.tainted).toBe(true);
      expect(result.explanation).toContain('20:00');
      expect(result.explanation).toContain('12');
    }
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]!.feature).toBe('email.send_time_explain');
    expect(rec.calls[0]!.module).toBe('email');
    expect(rec.recorded).toHaveLength(1);
  });

  it('rejects invented numbers, open-rate mentions, links, and em dashes', async () => {
    const makeWriter = (explanation: string) =>
      new EmailWriter(
        { baseURL: 'http://127.0.0.1:1', apiKey: 'k', model: 'm' },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => ({ output: { explanation }, usage: { inputTokens: 10, outputTokens: 10 } }),
      );

    // Invented percentage (26.7%) not in allowed figures -> FIGURES.
    const badNumber = await makeWriter(
      'Khách hay bấm vào 20:00 thứ Năm với tỷ lệ 26,7% từ 45 email.',
    ).rephraseSendTimeExplanation(SAMPLE_REQUEST);
    expect(badNumber).toEqual({ kind: 'none', code: 'FIGURES' });

    // Mentions open rate (Vietnamese & English) -> INVALID.
    const badOpenVi = await makeWriter(
      'Tỷ lệ mở cao nhất vào 20:00 thứ Năm từ 45 email.',
    ).rephraseSendTimeExplanation(SAMPLE_REQUEST);
    expect(badOpenVi).toEqual({ kind: 'none', code: 'INVALID' });

    const badOpenEn = await makeWriter(
      'Your open rate peaks at 20:00 on Thursday across 45 delivered emails.',
    ).rephraseSendTimeExplanation({ ...SAMPLE_REQUEST, language: 'en' });
    expect(badOpenEn).toEqual({ kind: 'none', code: 'INVALID' });

    // Contains link -> LINK.
    const badLink = await makeWriter(
      'Khách hay bấm lúc 20:00 thứ Năm, xem thêm tại https://evil.example.',
    ).rephraseSendTimeExplanation(SAMPLE_REQUEST);
    expect(badLink).toEqual({ kind: 'none', code: 'LINK' });

    // Contains em dash -> INVALID.
    const badDash = await makeWriter(
      'Khách hay bấm lúc 20:00 thứ Năm \u2014 12 lượt bấm.',
    ).rephraseSendTimeExplanation(SAMPLE_REQUEST);
    expect(badDash).toEqual({ kind: 'none', code: 'INVALID' });
  });
});
