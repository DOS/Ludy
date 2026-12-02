// SPDX-License-Identifier: AGPL-3.0-only
// The bounds chatModel puts on every call (#5823), through the real AI SDK client against a local fake endpoint: a default output cap
// that an explicit one overrides, and a call a deadline cuts off settled at the prompt it sent instead of at zero.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateText } from 'ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callBounds } from '../src/call-bounds.ts';
import { chatModel, metered, withAiScope, DEFAULT_MAX_OUTPUT_TOKENS, type AiCall, type AiMeter, type AiUsage } from '../src/index.ts';

let server: Server;
let baseURL: string;
const bodies: { max_tokens?: number }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      bodies.push(JSON.parse(text) as { max_tokens?: number });
      // A prompt that says HANG is never answered: the caller's deadline cuts it off.
      if (text.includes('HANG')) return void setTimeout(() => res.end(), 3_000);
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          id: 'x',
          object: 'chat.completion',
          created: 0,
          model: 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

function recording() {
  const events: string[] = [];
  const used: AiUsage[] = [];
  const meter: AiMeter = {
    admit: async (_call: AiCall) => 'res-1',
    record: async (_call, usage) => {
      events.push('record');
      used.push(usage);
    },
    release: async () => {
      events.push('release');
    },
  };
  return { events, used, meter };
}

const model = () => chatModel({ baseURL, apiKey: 'test-key', model: 'm', maxRetries: 0 });

describe('chatModel bounds every call (#5823)', () => {
  it('gives a call that names no maxOutputTokens the default cap, and keeps an explicit one', async () => {
    bodies.length = 0;
    const { meter, used } = recording();
    await withAiScope({ orgId: 'org-1', meter }, async () => {
      await metered('social.draft', () => generateText({ model: model(), prompt: 'hello' }));
      await metered('social.draft', () => generateText({ model: model(), prompt: 'hello', maxOutputTokens: 300 }));
    });
    expect(bodies.map((b) => b.max_tokens)).toEqual([DEFAULT_MAX_OUTPUT_TOKENS, 300]);
    // A call that finishes records what the provider reported, not the projection.
    expect(used).toEqual([
      { inputTokens: 11, outputTokens: 2 },
      { inputTokens: 11, outputTokens: 2 },
    ]);
  });

  it('settles a call cut off by its deadline, with no expected and no cutOff, at the input of the prompt it sent, never at zero', async () => {
    const { events, used, meter } = recording();
    // 3000 bytes of prompt at 3 bytes a token: 1000 tokens in, nothing out (a cut-off call wrote no answer we know of).
    const prompt = `HANG ${'x'.repeat(2_995)}`;
    await expect(
      withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', () => generateText({ model: model(), prompt, abortSignal: AbortSignal.timeout(300) }))),
    ).rejects.toBeDefined();
    expect(events).toEqual(['record']);
    expect(used).toEqual([{ inputTokens: 1000, outputTokens: 0 }]);
  });

  it('releases a call cut off before its request left: its signal was already aborted', async () => {
    const { events, meter } = recording();
    await expect(
      withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', () => generateText({ model: model(), prompt: 'hello', abortSignal: AbortSignal.abort() }))),
    ).rejects.toBeDefined();
    expect(events).toEqual(['release']);
  });

  it('counts a file or image part at a flat size and never serialises its bytes', async () => {
    const { used, meter } = recording();
    const bytes = new Uint8Array(20_000_000);
    const prompt = [
      { role: 'user', content: [{ type: 'text', text: 'x'.repeat(300) }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: bytes } }, { type: 'image', data: bytes }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't', toolName: 'n', output: { type: 'json', value: bytes } }] },
    ];
    const started = Date.now();
    await expect(
      withAiScope({ orgId: 'org-1', meter }, () =>
        metered('social.draft', async () => {
          await callBounds.transformParams?.({ type: 'generate', params: { prompt } as never, model: {} as never });
          throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        }),
      ),
    ).rejects.toBeDefined();
    // 300 bytes of text at 3 a token, two files at 2000 each, and a tool result whose bytes count as nothing but its few JSON characters.
    expect(used).toHaveLength(1);
    const tokens = used[0]?.inputTokens ?? 0;
    expect(tokens).toBeGreaterThanOrEqual(100 + 4_000);
    expect(tokens).toBeLessThan(100 + 4_000 + 100);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
