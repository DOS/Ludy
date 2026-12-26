// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Messenger Pillar 2 (#11757):
// SSRF URL validation, HMAC-SHA256 webhook signing, constant-time token verification & 24h rotation grace,
// structured App Card schema validation (XSS/URL safety), and Vy App Card summarization.
import { createHmac, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  isSafeAppCardUrl,
  mcpWakeUrlProblem,
  messengerWebhookBody,
  sanitizeAppCardText,
  summarizeAppCardForVy,
  zMessengerAppCard,
  zMessengerIncomingWebhookPayload,
} from '@ludy/kernel-contract';
import { wakeSignature } from '../src/mcp-wake.ts';
import {
  extractMessengerWebhookToken,
  isValidMessengerHookKey,
  isValidMessengerWebhookToken,
  makeMessengerIncomingWebhookCredentials,
  makeMessengerIncomingWebhookToken,
  verifyMessengerWebhookToken,
} from '../src/messenger-incoming-webhook.ts';

describe('Messenger Pillar 2 webhooks & App Cards unit tests (#11757)', () => {
  it('blocks SSRF / private / non-HTTPS outgoing webhook URLs', () => {
    expect(mcpWakeUrlProblem('https://hooks.example.com/ludy')).toBeNull();
    expect(mcpWakeUrlProblem('http://hooks.example.com/ludy')).not.toBeNull();
    expect(mcpWakeUrlProblem('https://127.0.0.1/hook')).not.toBeNull();
    expect(mcpWakeUrlProblem('https://169.254.169.254/latest/meta-data')).not.toBeNull();
    expect(mcpWakeUrlProblem('https://10.0.0.5/internal')).not.toBeNull();
    expect(mcpWakeUrlProblem('https://localhost/hook')).not.toBeNull();
    expect(mcpWakeUrlProblem('https://user:pass@hooks.example.com/hook')).not.toBeNull();
    expect(mcpWakeUrlProblem('https://hooks.example.com:8443/hook')).not.toBeNull();
  });

  it('produces deterministic canonical HMAC-SHA256 webhook signatures', () => {
    const eventId = randomUUID();
    const orgId = randomUUID();
    const channelId = randomUUID();
    const messageId = randomUUID();
    const body = messengerWebhookBody({
      eventId,
      eventType: 'message.card_posted',
      occurredAt: '2026-12-22T10:00:00.000Z',
      orgId,
      status: 'created',
      channelId,
      messageId,
      senderKind: 'app',
      appName: 'Order Bot',
      hasCard: true,
    });
    const secret = `whsec_${'a'.repeat(32)}`;
    const ts = '1797933600';
    const sig = wakeSignature(secret, ts, body);
    const expected = `v1=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;
    expect(sig).toBe(expected);
  });

  it('verifies incoming webhook tokens in constant time with 24h rotation grace and expiry', () => {
    const minted = makeMessengerIncomingWebhookCredentials();
    expect(isValidMessengerHookKey(minted.hookKey)).toBe(true);
    expect(isValidMessengerWebhookToken(minted.token)).toBe(true);
    expect(minted.tokenHint).toMatch(/^lmwh_[0-9a-f]{8}$/);

    const rotated = makeMessengerIncomingWebhookToken();
    const now = Date.parse('2026-12-22T12:00:00.000Z');
    const graceExpires = new Date(now + 24 * 60 * 60 * 1000);

    // Current token accepted
    expect(
      verifyMessengerWebhookToken(
        rotated.token,
        { tokenSha256: rotated.tokenSha256, previousTokenSha256: minted.tokenSha256, previousExpiresAt: graceExpires },
        now,
      ),
    ).toBe(true);

    // Previous token accepted within grace window
    expect(
      verifyMessengerWebhookToken(
        minted.token,
        { tokenSha256: rotated.tokenSha256, previousTokenSha256: minted.tokenSha256, previousExpiresAt: graceExpires },
        now + 60_000,
      ),
    ).toBe(true);

    // Previous token rejected after grace window expires
    expect(
      verifyMessengerWebhookToken(
        minted.token,
        { tokenSha256: rotated.tokenSha256, previousTokenSha256: minted.tokenSha256, previousExpiresAt: graceExpires },
        graceExpires.getTime() + 1000,
      ),
    ).toBe(false);

    // Wrong token rejected
    const wrong = makeMessengerIncomingWebhookToken();
    expect(
      verifyMessengerWebhookToken(
        wrong.token,
        { tokenSha256: rotated.tokenSha256, previousTokenSha256: minted.tokenSha256, previousExpiresAt: graceExpires },
        now,
      ),
    ).toBe(false);

    // Header extraction supports both Authorization: Bearer and X-Ludy-Webhook-Token
    expect(extractMessengerWebhookToken({ authorization: `Bearer ${minted.token}` })).toBe(minted.token);
    expect(extractMessengerWebhookToken({ webhookToken: minted.token })).toBe(minted.token);
    expect(extractMessengerWebhookToken({ authorization: 'Bearer invalid-short' })).toBeNull();
  });

  it('validates App Card payloads and rejects unsafe URLs and malformed cards', () => {
    expect(isSafeAppCardUrl('https://erp.example.com/orders/42')).toBe(true);
    expect(isSafeAppCardUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeAppCardUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeAppCardUrl('http://insecure.example.com/x')).toBe(false);

    expect(sanitizeAppCardText('Hello\u0000\u202EWorld')).toBe('HelloWorld');

    const valid = zMessengerIncomingWebhookPayload.safeParse({
      card: {
        title: 'Invoice #INV-2026-01 overdue',
        status: 'warning',
        fields: [{ label: 'Amount', value: '12,500,000 VND' }],
        actions: [
          {
            label: 'Open invoice',
            actionType: 'link',
            url: 'https://app.example.com/invoices/1',
          },
          {
            label: 'Ask Vy',
            actionType: 'reply_prompt',
            promptText: '@Vy draft a payment reminder for INV-2026-01',
          },
        ],
      },
    });
    expect(valid.success).toBe(true);

    const badLink = zMessengerAppCard.safeParse({
      title: 'XSS test',
      actions: [
        {
          label: 'Click me',
          actionType: 'link',
          url: 'javascript:alert(document.cookie)',
        },
      ],
    });
    expect(badLink.success).toBe(false);

    const emptyPayload = zMessengerIncomingWebhookPayload.safeParse({});
    expect(emptyPayload.success).toBe(false);
  });

  it('summarizes App Cards cleanly for Vy channel context without raw HTML or URLs', () => {
    const parsed = zMessengerAppCard.parse({
      title: 'Payment failed',
      subtitle: 'Bank sync timeout',
      status: 'error',
      statusLabel: 'Failed',
      fields: [{ label: 'Account', value: 'VCB-001' }],
      actions: [{ label: 'Open', actionType: 'link', url: 'https://bank.example.com/tx/1' }],
    });
    const summary = summarizeAppCardForVy('Bank Monitor', parsed);
    expect(summary).toContain('[App: Bank Monitor]');
    expect(summary).toContain('Payment failed (Failed)');
    expect(summary).toContain('Account: VCB-001');
    expect(summary).not.toContain('https://bank.example.com');
  });
});
