// SPDX-License-Identifier: AGPL-3.0-only
// In-memory unit tests for External Email API v1.1 Slice 3 outbound HMAC webhook secret sealing,
// minute sweep, and delivery worker (#10370).
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { Db } from '@ludy/db';
import {
  emailWebhookBody,
  type EmailHookDeliveryRow,
  type EmailHookTargetRow,
  type EmailWebhookPayload,
} from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, type Runtime } from '@ludy/kernel-runtime';
import { WAKE_RETRY_LIMIT, wakeSignature } from '../src/mcp-wake.ts';
import {
  EMAIL_WEBHOOK_PROVIDER,
  makeEmailWebhookSecret,
  runEmailHookDelivery,
  runEmailHookSweep,
  type EmailHookJob,
} from '../src/email-hook.ts';

const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((done) => s.close(() => done()))));
});

const ORG = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4b11';
const ENDPOINT = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4b12';
const DELIVERY = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4b13';
const MESSAGE = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4b14';

const DELIVERED_PAYLOAD: EmailWebhookPayload = {
  eventId: DELIVERY,
  eventType: 'email.delivered',
  occurredAt: '2026-12-20T09:00:00.000Z',
  orgId: ORG,
  status: 'delivered',
  messageId: MESSAGE,
};

interface Seen {
  method?: string | undefined;
  url?: string | undefined;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function startReceiver(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      handler(req, res);
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { port: (server.address() as AddressInfo).port, seen };
}

const localEgress = {
  httpsOnly: false,
  anyPort: true,
  resolve: async () => [{ address: '127.0.0.1', family: 4 as const }],
  allowed: (addr: string) => addr === '127.0.0.1',
};

function sealSecret(secret: string, endpointId = ENDPOINT) {
  const sealed = vault.seal(secret, {
    orgId: ORG,
    provider: EMAIL_WEBHOOK_PROVIDER,
    externalAccountId: endpointId,
  });
  return { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') };
}

function stubRuntime(options: {
  appOn?: boolean | ((orgId: string) => boolean);
  delivery: EmailHookDeliveryRow | null;
  target: EmailHookTargetRow | null;
}) {
  const executed: Array<{ name: string; input: Record<string, unknown> }> = [];
  const queried: string[] = [];
  const runtime = {
    appOn: async (orgId: string) =>
      typeof options.appOn === 'function' ? options.appOn(orgId) : (options.appOn ?? true),
    query: async (name: string) => {
      queried.push(name);
      if (name === 'email.hook.delivery') return options.delivery;
      if (name === 'email.hook.target') return options.target;
      return null;
    },
    execute: async (name: string, input: Record<string, unknown>) => {
      executed.push({ name, input });
      return {};
    },
  } as unknown as Runtime;
  return { runtime, executed, queried };
}

describe('email-hook secret sealing, sweep, & delivery (#10370)', () => {
  it('mints whsec_ secret + whk_ hint bound to (orgId, email-webhook, endpointId) and never leaks clear secret', () => {
    const made = makeEmailWebhookSecret(vault, ORG, ENDPOINT);
    expect(made.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(made.credential.secretHint).toMatch(/^whk_[0-9a-f]{8}$/);
    expect(JSON.stringify(made.credential)).not.toContain(made.secret);

    const opened = vault.open(
      {
        keyId: made.credential.keyId,
        envelope: Buffer.from(made.credential.secretEnvelope, 'base64'),
      },
      { orgId: ORG, provider: EMAIL_WEBHOOK_PROVIDER, externalAccountId: ENDPOINT },
    );
    expect(opened).toBe(made.secret);

    expect(() =>
      vault.open(
        {
          keyId: made.credential.keyId,
          envelope: Buffer.from(made.credential.secretEnvelope, 'base64'),
        },
        { orgId: ORG, provider: EMAIL_WEBHOOK_PROVIDER, externalAccountId: randomUUID() },
      ),
    ).toThrow();

    expect(() =>
      makeEmailWebhookSecret(
        {
          id: 'none',
          seal: () => {
            throw new Error('x');
          },
          open: () => {
            throw new Error('x');
          },
        } as never,
        ORG,
        ENDPOINT,
      ),
    ).toThrow(/CREDENTIAL_KEY/);
  });

  it('posts canonical PII-minimal JSON with event ID, timestamp, and dual v1 HMAC signatures during rotation grace', async () => {
    const r = await startReceiver((_req, res) => res.writeHead(200).end('ok'));
    const currentSecret = `whsec_${randomUUID()}`;
    const prevSecret = `whsec_${randomUUID()}`;
    const { runtime, executed } = stubRuntime({
      delivery: {
        id: DELIVERY,
        endpointId: ENDPOINT,
        messageId: MESSAGE,
        messageSource: 'email.api_v1',
        contactPointId: null,
        eventType: 'email.delivered',
        payload: DELIVERED_PAYLOAD,
        status: 'queued',
        attempts: 0,
      },
      target: {
        id: ENDPOINT,
        url: `http://hooks.example.test:${r.port}/email`,
        sealed: sealSecret(currentSecret),
        previous: sealSecret(prevSecret),
      },
    });

    const outcome = await runEmailHookDelivery(
      { runtime, broker: vault, now: () => 1_700_000_000_000, egress: localEgress },
      { orgId: ORG, id: DELIVERY },
      { retryCount: 0, retryLimit: WAKE_RETRY_LIMIT },
    );
    expect(outcome).toBe('sent');
    expect(r.seen).toHaveLength(1);
    const req = r.seen[0]!;
    const expectedBody = emailWebhookBody(DELIVERED_PAYLOAD);
    expect(req.body).toBe(expectedBody);
    expect(req.headers['ludy-event-id']).toBe(DELIVERY);
    expect(req.headers['ludy-timestamp']).toBe('1700000000');
    expect(req.headers['ludy-signature']).toBe(
      `${wakeSignature(currentSecret, '1700000000', expectedBody)},${wakeSignature(prevSecret, '1700000000', expectedBody)}`,
    );
    expect(executed).toEqual([{ name: 'email.hook.record', input: { id: DELIVERY, outcome: 'sent', code: 200 } }]);
  });

  it('preserves validated custom ASCII tags on mail delivery webhook payloads (#11819)', async () => {
    const r = await startReceiver((_req, res) => res.writeHead(200).end('ok'));
    const secret = `whsec_${randomUUID()}`;
    const taggedPayload: EmailWebhookPayload = {
      ...DELIVERED_PAYLOAD,
      tags: [
        { name: 'service', value: 'dos-billing' },
        { name: 'env', value: 'prod' },
      ],
    };
    const { runtime, executed } = stubRuntime({
      delivery: {
        id: DELIVERY,
        endpointId: ENDPOINT,
        messageId: MESSAGE,
        messageSource: 'email.api_v1',
        contactPointId: null,
        eventType: 'email.delivered',
        payload: taggedPayload,
        status: 'queued',
        attempts: 0,
      },
      target: {
        id: ENDPOINT,
        url: `http://hooks.example.test:${r.port}/email`,
        sealed: sealSecret(secret),
        previous: null,
      },
    });

    const outcome = await runEmailHookDelivery(
      { runtime, broker: vault, now: () => 1_700_000_000_000, egress: localEgress },
      { orgId: ORG, id: DELIVERY },
      { retryCount: 0, retryLimit: WAKE_RETRY_LIMIT },
    );
    expect(outcome).toBe('sent');
    expect(r.seen).toHaveLength(1);
    const body = JSON.parse(r.seen[0]!.body) as Record<string, unknown>;
    expect(body['tags']).toEqual([
      { name: 'service', value: 'dos-billing' },
      { name: 'env', value: 'prod' },
    ]);
    expect(executed).toEqual([{ name: 'email.hook.record', input: { id: DELIVERY, outcome: 'sent', code: 200 } }]);
  });

  it('drops non-email.api_v1 mail deliveries and orgs with email app disabled without opening secrets or hitting network', async () => {
    const r = await startReceiver((_req, res) => res.writeHead(200).end('ok'));
    for (const badSource of ['email.campaign', 'email.api_v1.doi', 'hr.payslip', null] as const) {
      const { runtime, executed, queried } = stubRuntime({
        delivery: {
          id: DELIVERY,
          endpointId: ENDPOINT,
          messageId: MESSAGE,
          messageSource: badSource,
          contactPointId: null,
          eventType: 'email.delivered',
          payload: DELIVERED_PAYLOAD,
          status: 'queued',
          attempts: 0,
        },
        target: {
          id: ENDPOINT,
          url: `http://hooks.example.test:${r.port}/email`,
          sealed: sealSecret('whsec_never_opened'),
          previous: null,
        },
      });

      const res = await runEmailHookDelivery(
        { runtime, broker: vault, egress: localEgress },
        { orgId: ORG, id: DELIVERY },
        { retryCount: 0, retryLimit: WAKE_RETRY_LIMIT },
      );
      expect(res).toBe('dropped');
      expect(queried).not.toContain('email.hook.target');
      expect(executed).toEqual([{ name: 'email.hook.record', input: { id: DELIVERY, outcome: 'dropped' } }]);
    }

    const offStub = stubRuntime({ appOn: false, delivery: null, target: null });
    const offRes = await runEmailHookDelivery(
      { runtime: offStub.runtime, broker: vault, egress: localEgress },
      { orgId: ORG, id: DELIVERY },
      { retryCount: 0, retryLimit: WAKE_RETRY_LIMIT },
    );
    expect(offRes).toBe('dropped');
    expect(offStub.queried).toEqual([]);
    expect(r.seen).toHaveLength(0);
  });

  it('records retry and throws while retries remain, then records failed on the final attempt', async () => {
    const r = await startReceiver((_req, res) => res.writeHead(503).end('unavailable'));
    const secret = `whsec_${randomUUID()}`;
    const baseDelivery: EmailHookDeliveryRow = {
      id: DELIVERY,
      endpointId: ENDPOINT,
      messageId: MESSAGE,
      messageSource: 'email.api_v1',
      contactPointId: null,
      eventType: 'email.delivered',
      payload: DELIVERED_PAYLOAD,
      status: 'queued',
      attempts: 0,
    };
    const baseTarget: EmailHookTargetRow = {
      id: ENDPOINT,
      url: `http://hooks.example.test:${r.port}/email`,
      sealed: sealSecret(secret),
      previous: null,
    };

    const firstTry = stubRuntime({ delivery: baseDelivery, target: baseTarget });
    await expect(
      runEmailHookDelivery(
        { runtime: firstTry.runtime, broker: vault, egress: localEgress },
        { orgId: ORG, id: DELIVERY },
        { retryCount: 0, retryLimit: WAKE_RETRY_LIMIT },
      ),
    ).rejects.toThrow(/not delivered/);
    expect(firstTry.executed).toEqual([
      { name: 'email.hook.record', input: { id: DELIVERY, outcome: 'retry', code: 503 } },
    ]);

    const finalTry = stubRuntime({ delivery: baseDelivery, target: baseTarget });
    const finalOutcome = await runEmailHookDelivery(
      { runtime: finalTry.runtime, broker: vault, egress: localEgress },
      { orgId: ORG, id: DELIVERY },
      { retryCount: WAKE_RETRY_LIMIT, retryLimit: WAKE_RETRY_LIMIT },
    );
    expect(finalOutcome).toBe('failed');
    expect(finalTry.executed).toEqual([
      { name: 'email.hook.record', input: { id: DELIVERY, outcome: 'failed', code: 503 } },
    ]);
  });

  it('sweep hands over open rows when email app is on, skips off orgs, and expires aged rows', async () => {
    const orgOff = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4b99';
    const sendId = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4b21';
    const skipId = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4b22';
    const expireId = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4b23';

    const { runtime, executed } = stubRuntime({
      appOn: (orgId) => orgId === ORG,
      delivery: null,
      target: null,
    });
    const sentJobs: EmailHookJob[] = [];
    const fakeDb = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (node: unknown) => ({ sql: '', parameters: [], query: node }),
        executeQuery: async () => ({
          rows: [
            { org_id: ORG, id: sendId, kind: 'send' },
            { org_id: orgOff, id: skipId, kind: 'send' },
            { org_id: orgOff, id: expireId, kind: 'expire' },
          ],
        }),
      }),
    } as unknown as Db;

    const result = await runEmailHookSweep({
      runtime,
      workerDb: fakeDb,
      send: async (job) => {
        sentJobs.push(job);
      },
    });
    expect(result).toEqual({ handedOver: 1, expired: 1, failures: 0 });
    expect(sentJobs).toEqual([{ orgId: ORG, id: sendId }]);
    expect(executed).toEqual([
      { name: 'email.hook.queued', input: { id: sendId } },
      { name: 'email.hook.record', input: { id: expireId, outcome: 'expired' } },
    ]);
  });
});
