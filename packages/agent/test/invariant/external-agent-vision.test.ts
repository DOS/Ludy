// SPDX-License-Identifier: AGPL-3.0-only
// Images in a Vy turn (#13114 Phase 2): off by default, inline only, reserved on the AI meter, and sent once more as text when the gateway refuses them.
import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  EXTERNAL_AGENT_VISION_MAX_IMAGE_BYTES,
  EXTERNAL_AGENT_VISION_RESERVE_TOKENS_PER_IMAGE,
  ExternalAgentHttpError,
  ExternalAgentValidationError,
  createExternalAgentHttpClient,
  parseExternalAgentEnv,
  withAiScope,
  type AiCall,
  type AiMeter,
  type AiUsage,
  type ExternalAgentImageAttachment,
  type ExternalAgentStreamEvent,
  type SendExternalAgentMessageInput,
} from '../../src/index.ts';

const { privateKey } = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function image(bytes: Uint8Array = Buffer.from('pixels'), over: Partial<ExternalAgentImageAttachment> = {}): ExternalAgentImageAttachment {
  return {
    attachmentId: 'att-1',
    mimeType: 'image/png',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.byteLength,
    mediaUrl: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`,
    ...over,
  };
}

interface SentMessage {
  key: string | null;
  content: Array<{ type: string; text?: string; image_url?: { url: string; detail: string } }>;
}

function setup(options: { visionEnabled?: boolean; tokenStatus?: number; statuses?: number[]; onMessage?: () => void } = {}) {
  const sent: SentMessage[] = [];
  const admitted: AiCall[] = [];
  const recorded: AiUsage[] = [];
  let released = 0;
  let tokenCalls = 0;
  const statuses = [...(options.statuses ?? [])];
  const client = createExternalAgentHttpClient(
    { gatewayUrl: 'https://gateway.example.test', clientId: 'c1', keyId: 'k1', privateKeyPem: privateKey, visionEnabled: options.visionEnabled },
    {
      fetch: async (input, init) => {
        if (String(input).endsWith('/v1/apps/oauth/token')) {
          tokenCalls += 1;
          return new Response(JSON.stringify({ access_token: 'tok', expires_in: 300 }), { status: options.tokenStatus ?? 200 });
        }
        sent.push({ key: new Headers(init?.headers).get('idempotency-key'), content: (JSON.parse(String(init?.body)) as SentMessage).content });
        options.onMessage?.();
        init?.signal?.throwIfAborted();
        const status = statuses.shift() ?? 200;
        if (status !== 200) return new Response(JSON.stringify({ code: 'REFUSED' }), { status });
        return new Response('event: agent.message\ndata: {"session_id":"s1","message_id":"m1","text":"ok","usage":{"input_tokens":900,"output_tokens":5}}\n\n');
      },
    },
  );
  const meter: AiMeter = {
    async admit(call) {
      admitted.push(call);
      return `res-${admitted.length}`;
    },
    async record(_call, usage) {
      recorded.push(usage);
    },
    async release() {
      released += 1;
    },
  };
  const send = async (over: Partial<SendExternalAgentMessageInput> = {}, use: AiMeter = meter) => {
    const events: ExternalAgentStreamEvent[] = [];
    await withAiScope({ orgId: 'org-1', meter: use }, async () => {
      for await (const event of client.sendMessage({
        agentId: 'vy', sessionId: 's1', scope: { grantId: 'g1' }, text: 'see image 1', textWithoutImages: 'no image', attachments: [image()], idempotencyKey: 'key-1', ...over,
      })) events.push(event);
    });
    return events;
  };
  return { client, send, sent, admitted, recorded, released: () => released, tokenCalls: () => tokenCalls };
}

describe('AGENT_GATEWAY_VISION_ENABLED', () => {
  const env = { AGENT_GATEWAY_URL: 'https://gateway.example.test', AGENT_GATEWAY_CLIENT_ID: 'c', AGENT_GATEWAY_KEY_ID: 'k', AGENT_GATEWAY_PRIVATE_KEY_PEM: privateKey };

  it('is off unless it is exactly true, and refuses anything unclear', () => {
    expect(parseExternalAgentEnv(env)?.visionEnabled).toBeUndefined();
    expect(parseExternalAgentEnv({ ...env, AGENT_GATEWAY_VISION_ENABLED: 'false' })?.visionEnabled).toBeUndefined();
    expect(parseExternalAgentEnv({ ...env, AGENT_GATEWAY_VISION_ENABLED: 'true' })?.visionEnabled).toBe(true);
    expect(() => parseExternalAgentEnv({ ...env, AGENT_GATEWAY_VISION_ENABLED: 'yes' })).toThrow(/VISION_ENABLED/);
    expect(parseExternalAgentEnv({ AGENT_GATEWAY_VISION_ENABLED: 'false' })).toBeNull();
    expect(() => parseExternalAgentEnv({ AGENT_GATEWAY_VISION_ENABLED: 'true' })).toThrow(/AGENT_GATEWAY_URL/);
  });
});

describe('sendMessage with images', () => {
  it('sends the plain text alone when vision is off', async () => {
    const t = setup();
    expect(t.client.visionEnabled).toBe(false);
    await t.send();
    expect(t.sent).toEqual([{ key: 'key-1', content: [{ type: 'text', text: 'no image' }] }]);
    expect(t.admitted[0]?.expected).toBeUndefined();
  });

  it('sends the images after the text, reserves them, and records what the gateway reports', async () => {
    const t = setup({ visionEnabled: true });
    const second = image(Buffer.from('other'));
    await t.send({ attachments: [image(), second] });
    expect(t.sent).toEqual([{
      key: 'key-1',
      content: [
        { type: 'text', text: 'see image 1' },
        { type: 'image_url', image_url: { url: image().mediaUrl, detail: 'auto' } },
        { type: 'image_url', image_url: { url: second.mediaUrl, detail: 'auto' } },
      ],
    }]);
    expect(t.admitted[0]?.expected).toEqual({ inputTokens: 2 * EXTERNAL_AGENT_VISION_RESERVE_TOKENS_PER_IMAGE, outputTokens: 0 });
    expect(t.recorded).toEqual([{ inputTokens: 900, outputTokens: 5 }]);
  });

  it.each([400, 413, 415, 422])('falls back to text under another stable key when the gateway answers %i', async (status) => {
    const t = setup({ visionEnabled: true, statuses: [status, 200, status, 200] });
    expect((await t.send()).map((event) => event.type)).toEqual(['agent.message']);
    expect(t.sent[1]?.content).toEqual([{ type: 'text', text: 'no image' }]);
    expect(t.sent[1]?.key).toMatch(/^[0-9a-f]{64}\.text$/);
    expect(t.released()).toBe(1);
    expect(t.recorded).toHaveLength(1);
    // The caller's retry of the same turn uses the same two keys, so the gateway still runs it once.
    await t.send();
    expect(t.sent.map((message) => message.key).slice(2)).toEqual(t.sent.map((message) => message.key).slice(0, 2));
  });

  it('does not send again for an outage, a rate limit or a refused sign-in', async () => {
    for (const status of [401, 429, 503]) {
      const t = setup({ visionEnabled: true, statuses: [status] });
      await expect(t.send()).rejects.toBeInstanceOf(ExternalAgentHttpError);
      expect(t.sent).toHaveLength(1);
    }
  });

  it('does not take a refused token request for a refused image', async () => {
    const t = setup({ visionEnabled: true, tokenStatus: 400 });
    await expect(t.send()).rejects.toMatchObject({ name: 'ExternalAgentHttpError', status: 400 });
    expect([t.tokenCalls(), t.sent.length, t.admitted.length]).toEqual([1, 0, 1]);
  });

  it('makes no call when the budget is spent, and settles the images of a turn that was stopped', async () => {
    const spent = setup({ visionEnabled: true });
    await expect(spent.send({}, { async admit() { throw new AiBudgetExhaustedError('org', null); }, async record() {} })).rejects.toBeInstanceOf(AiBudgetExhaustedError);
    expect(spent.sent).toHaveLength(0);

    const stop = new AbortController();
    const t = setup({ visionEnabled: true, onMessage: () => stop.abort() });
    await expect(t.send({ signal: stop.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(t.sent).toHaveLength(1);
    expect(t.recorded).toEqual([{ inputTokens: EXTERNAL_AGENT_VISION_RESERVE_TOKENS_PER_IMAGE, outputTokens: 0 }]);
  });

  it('accepts only inline images that match their type, size and hash', async () => {
    expect(EXTERNAL_AGENT_VISION_MAX_IMAGE_BYTES).toBe(2 * 1024 * 1024);
    expect(EXTERNAL_AGENT_VISION_RESERVE_TOKENS_PER_IMAGE).toBe(1_500);
    const t = setup({ visionEnabled: true });
    const bad = [
      [image(undefined, { mediaUrl: 'https://files.example.test/a.png' })],
      [image(undefined, { mediaUrl: 'data:image/svg+xml;base64,AAAA', mimeType: 'image/svg+xml' as never })],
      [image(undefined, { mimeType: 'image/jpeg' })],
      [image(undefined, { sha256: '0'.repeat(64) })],
      [image(undefined, { sizeBytes: 1 })],
      [image(Buffer.alloc(EXTERNAL_AGENT_VISION_MAX_IMAGE_BYTES + 3))],
      [image(), image(), image(), image()],
    ];
    for (const attachments of bad) await expect(t.send({ attachments })).rejects.toBeInstanceOf(ExternalAgentValidationError);
    expect(t.sent).toHaveLength(0);
  });
});
