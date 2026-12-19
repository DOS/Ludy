// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for BYO social listening webhook verification & Uy AI triage orchestrator (#9894).
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { SocialListeningItem } from '@ludy/kernel-contract';
import { SOCIAL_LISTENING_BINDING_PROVIDER } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, type Runtime } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { renderNotificationMail } from '../src/notification-mail.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { runSocialListeningAiTriage } from '../src/social-listening-ai.ts';
import {
  acceptSocialListeningWebhook,
  computeListeningWebhookSignature,
  isValidListeningHookKey,
  ListeningDeliveryReplayCache,
  verifyListeningWebhookHeaders,
  verifyListeningWebhookSignature,
} from '../src/social-listening-webhook.ts';

function sampleItem(over: Partial<SocialListeningItem> = {}): SocialListeningItem {
  return {
    id: randomUUID(),
    sourceId: null,
    ingestChannel: 'webhook',
    sourceLabel: 'Google Reviews',
    externalId: 'rev-101',
    platform: 'google_reviews',
    itemKind: 'review',
    authorName: 'Nguyen An',
    authorHandle: '@nguyenan',
    title: 'Giao hang cham',
    body: 'Giao hang cham qua, minh doi 5 ngay roi',
    externalUrl: 'https://example.com/reviews/101',
    rating: 2,
    publishedAt: '2026-12-18T10:00:00.000Z',
    sentiment: 'negative',
    triageSource: 'rules',
    matchedKeywords: ['giao hang cham'],
    aiReason: null,
    aiReplyDraft: null,
    aiSuggestCrmFollowup: false,
    aiTriagedAt: null,
    status: 'open',
    triageNote: null,
    decidedBy: null,
    decidedAt: null,
    conversationId: null,
    partyId: null,
    taskId: null,
    tainted: true,
    actorOrigin: 'webhook',
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T10:00:00.000Z',
    ...over,
  };
}

describe('social-listening-webhook helpers (#9894)', () => {
  const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
  const nowSec = String(Math.floor(nowMs / 1000));

  it('validates 32-char base64url hook keys', () => {
    expect(isValidListeningHookKey('a'.repeat(32))).toBe(true);
    expect(isValidListeningHookKey('A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5_-')).toBe(true);
    expect(isValidListeningHookKey('short')).toBe(false);
    expect(isValidListeningHookKey('a'.repeat(31) + '!')).toBe(false);
  });

  it('checks signature, timestamp freshness, and delivery headers before body read', () => {
    const sig = `sha256=${'a'.repeat(64)}`;
    expect(verifyListeningWebhookHeaders({ signature: sig, timestamp: nowSec, delivery: 'd-1' }, nowMs)).toEqual({
      ok: true,
      signatureHex: 'a'.repeat(64),
      timestampRaw: nowSec,
      deliveryId: 'd-1',
    });

    expect(verifyListeningWebhookHeaders({ signature: undefined, timestamp: nowSec, delivery: 'd-1' }, nowMs)).toEqual({
      ok: false,
      status: 401,
      code: 'WEBHOOK_UNAUTHORIZED',
    });

    expect(verifyListeningWebhookHeaders({ signature: 'bad', timestamp: nowSec, delivery: 'd-1' }, nowMs)).toEqual({
      ok: false,
      status: 401,
      code: 'WEBHOOK_UNAUTHORIZED',
    });

    const stale = String(Math.floor(nowMs / 1000) - 301);
    expect(verifyListeningWebhookHeaders({ signature: sig, timestamp: stale, delivery: 'd-1' }, nowMs)).toEqual({
      ok: false,
      status: 401,
      code: 'WEBHOOK_TIMESTAMP_EXPIRED',
    });

    const future = String(Math.floor(nowMs / 1000) + 301);
    expect(verifyListeningWebhookHeaders({ signature: sig, timestamp: future, delivery: 'd-1' }, nowMs)).toEqual({
      ok: false,
      status: 401,
      code: 'WEBHOOK_TIMESTAMP_EXPIRED',
    });

    expect(verifyListeningWebhookHeaders({ signature: sig, timestamp: nowSec, delivery: undefined }, nowMs)).toEqual({
      ok: false,
      status: 400,
      code: 'WEBHOOK_MALFORMED',
    });
  });

  it('verifies HMAC-SHA256 signatures in constant time', () => {
    const secret = 's'.repeat(64);
    const body = '{"externalId":"1","platform":"web","body":"hi"}';
    const sig = computeListeningWebhookSignature(secret, nowSec, body);
    const sigHex = sig.slice('sha256='.length);
    expect(verifyListeningWebhookSignature(secret, nowSec, body, sigHex)).toBe(true);
    expect(verifyListeningWebhookSignature(secret, nowSec, body + ' ', sigHex)).toBe(false);
    expect(verifyListeningWebhookSignature('x'.repeat(64), nowSec, body, sigHex)).toBe(false);
    expect(verifyListeningWebhookSignature(secret, nowSec, body, 'deadbeef')).toBe(false);
  });

  it('deduplicates delivery ids within TTL and expires them afterwards', () => {
    const cache = new ListeningDeliveryReplayCache({ ttlMs: 60_000, maxEntries: 10 });
    expect(cache.seen('src-1:del-1', nowMs)).toBe(false);
    cache.mark('src-1:del-1', nowMs);
    expect(cache.seen('src-1:del-1', nowMs + 10_000)).toBe(true);
    expect(cache.seen('src-2:del-1', nowMs + 10_000)).toBe(false);
    expect(cache.seen('src-1:del-1', nowMs + 61_000)).toBe(false);
  });

  it('rejects malformed JSON and invalid payload schema after valid HMAC verification', async () => {
    const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const orgId = randomUUID();
    const sourceId = randomUUID();
    const secret = randomBytes(32).toString('hex');
    const sealed = vault.seal(secret, { orgId, provider: SOCIAL_LISTENING_BINDING_PROVIDER, externalAccountId: sourceId });
    const hookKey = 'k'.repeat(32);

    const runtime = {
      orgless: vi.fn(async () => ({
        org_id: orgId,
        source_id: sourceId,
        name: 'Test Hook',
        keywords: [],
        negative_keywords: [],
        spike_threshold: 3,
        key_id: sealed.keyId,
        envelope: sealed.envelope,
      })),
      appOn: vi.fn(async () => true),
    } as unknown as Runtime;
    const billing = { entitlements: vi.fn(async () => ['full'] as readonly string[]) };
    const sourceBudget = new RateLimiter({ perMinute: 60 });

    const badJson = '{not-json';
    const r1 = await acceptSocialListeningWebhook(
      runtime,
      vault,
      {
        hookKey,
        rawBody: badJson,
        bodyBytes: Buffer.byteLength(badJson, 'utf8'),
        signature: computeListeningWebhookSignature(secret, nowSec, badJson),
        timestamp: nowSec,
        delivery: 'd-json',
      },
      sourceBudget,
      new ListeningDeliveryReplayCache(),
      billing,
      () => nowMs,
    );
    expect(r1).toEqual({ status: 400, code: 'WEBHOOK_MALFORMED' });

    const badPayload = JSON.stringify({ externalId: '', platform: 'web', body: '' });
    const r2 = await acceptSocialListeningWebhook(
      runtime,
      vault,
      {
        hookKey,
        rawBody: badPayload,
        bodyBytes: Buffer.byteLength(badPayload, 'utf8'),
        signature: computeListeningWebhookSignature(secret, nowSec, badPayload),
        timestamp: nowSec,
        delivery: 'd-schema',
      },
      sourceBudget,
      new ListeningDeliveryReplayCache(),
      billing,
      () => nowMs,
    );
    expect(r2).toEqual({ status: 400, code: 'WEBHOOK_MALFORMED' });

    const nulPayload = JSON.stringify({ externalId: 'ext-nul', platform: 'web', body: 'bad\u0000text' });
    const r3 = await acceptSocialListeningWebhook(
      runtime,
      vault,
      {
        hookKey,
        rawBody: nulPayload,
        bodyBytes: Buffer.byteLength(nulPayload, 'utf8'),
        signature: computeListeningWebhookSignature(secret, nowSec, nulPayload),
        timestamp: nowSec,
        delivery: 'd-nul',
      },
      sourceBudget,
      new ListeningDeliveryReplayCache(),
      billing,
      () => nowMs,
    );
    expect(r3).toEqual({ status: 400, code: 'WEBHOOK_MALFORMED' });
  });
});

describe('runSocialListeningAiTriage orchestrator (#9894)', () => {
  const actor = { type: 'user' as const, userId: randomUUID(), aal: 'aal1' as const };
  const orgId = randomUUID();

  it('returns off when triager is null without calling AI', async () => {
    const item = sampleItem();
    const runtime = {
      query: vi.fn(async () => ({ item, aiStopped: false, aiBudgetSpent: false })),
      execute: vi.fn(),
    } as unknown as Runtime;

    const out = await runSocialListeningAiTriage({
      runtime,
      orgId,
      actor,
      itemId: item.id,
      triager: null,
      budget: new DraftBudget({ perOrgPerMinute: 10, perUserPerMinute: 10 }),
    });
    expect(out.state).toBe('off');
    expect(out.item).toEqual(item);
  });

  it('returns paused or budget when org AI kill switch or budget cap blocks triage', async () => {
    const item = sampleItem();
    const triager = vi.fn();
    const budget = new DraftBudget({ perOrgPerMinute: 10, perUserPerMinute: 10 });

    const pausedRt = {
      query: vi.fn(async () => ({ item, aiStopped: true, aiBudgetSpent: false })),
      execute: vi.fn(),
    } as unknown as Runtime;
    expect((await runSocialListeningAiTriage({ runtime: pausedRt, orgId, actor, itemId: item.id, triager, budget })).state).toBe('paused');

    const budgetRt = {
      query: vi.fn(async () => ({ item, aiStopped: false, aiBudgetSpent: true })),
      execute: vi.fn(),
    } as unknown as Runtime;
    expect((await runSocialListeningAiTriage({ runtime: budgetRt, orgId, actor, itemId: item.id, triager, budget })).state).toBe('budget');
    expect(triager).not.toHaveBeenCalled();
  });

  it('returns refused without mutating item when Uy refuses prompt-injected mention', async () => {
    const item = sampleItem();
    const runtime = {
      query: vi.fn(async () => ({ item, aiStopped: false, aiBudgetSpent: false })),
      execute: vi.fn(),
    } as unknown as Runtime;
    const triager = vi.fn(async () => ({ kind: 'refused' as const, code: 'AI_OUTPUT_UNSAFE' as const }));

    const out = await runSocialListeningAiTriage({
      runtime,
      orgId,
      actor,
      itemId: item.id,
      triager,
      budget: new DraftBudget({ perOrgPerMinute: 10, perUserPerMinute: 10 }),
    });
    expect(out.state).toBe('refused');
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('persists Uy AI triage output through social.listening.item.triage_ai_save on ok', async () => {
    const item = sampleItem();
    const saved = sampleItem({
      id: item.id,
      sentiment: 'urgent_complaint',
      triageSource: 'uy_ai',
      aiReason: 'Khach cho don 5 ngay va rat buc xuc.',
      aiReplyDraft: 'Xin loi anh/chi ve su cham tre giao hang, ben em se kiem tra van don ngay a.',
      aiSuggestCrmFollowup: true,
      aiTriagedAt: '2026-12-18T12:05:00.000Z',
    });
    const runtime = {
      query: vi.fn(async () => ({ item, aiStopped: false, aiBudgetSpent: false })),
      execute: vi.fn(async () => ({ item: saved })),
    } as unknown as Runtime;
    const triager = vi.fn(async () => ({
      kind: 'ok' as const,
      triage: {
        sentiment: 'urgent_complaint' as const,
        reason: saved.aiReason!,
        suggestedReply: saved.aiReplyDraft!,
        suggestCrmFollowup: true,
      },
    }));

    const out = await runSocialListeningAiTriage({
      runtime,
      orgId,
      actor,
      itemId: item.id,
      triager,
      budget: new DraftBudget({ perOrgPerMinute: 10, perUserPerMinute: 10 }),
    });
    expect(out.state).toBe('ok');
    expect(out.item.sentiment).toBe('urgent_complaint');
    expect(out.suggestCrmFollowup).toBe(true);
    expect(runtime.execute).toHaveBeenCalledWith(
      'social.listening.item.triage_ai_save',
      {
        id: item.id,
        sentiment: 'urgent_complaint',
        reason: saved.aiReason,
        suggestedReply: saved.aiReplyDraft,
        suggestCrmFollowup: true,
      },
      { actor, orgId },
    );
  });

  it('renders urgent listening notification emails (single and spike) for /social?tab=attention', async () => {
    const single = await renderNotificationMail({
      messageId: 'm-listening-1',
      brand: 'Ludy',
      publicUrl: 'https://app.ludy.example',
      inboundAddress: null,
      subject: 'Có phản hồi khẩn cấp cần kiểm tra',
      payload: {
        kind: 'listening_urgent',
        org: 'Tiệm Bánh A',
        path: '/tiem-banh-a/social?tab=attention',
      },
      execute: () => Promise.reject(new Error('not used')),
    });
    expect(single).not.toBeNull();
    expect(single?.text).toContain('Xem phản hồi cần xử lý: https://app.ludy.example/tiem-banh-a/social?tab=attention');
    expect(single?.html).toContain('Xem phản hồi cần xử lý');

    const spike = await renderNotificationMail({
      messageId: 'm-listening-2',
      brand: 'Ludy',
      publicUrl: 'https://app.ludy.example',
      inboundAddress: null,
      subject: 'Phát hiện 3 phản hồi tiêu cực cần kiểm tra',
      payload: {
        kind: 'listening_urgent',
        org: 'Tiệm Bánh A',
        path: '/tiem-banh-a/social?tab=attention',
        spiked: '1',
        count: '3',
      },
      execute: () => Promise.reject(new Error('not used')),
    });
    expect(spike).not.toBeNull();
    expect(spike?.text).toContain('Phát hiện 3 phản hồi tiêu cực trong 24 giờ qua');
    expect(spike?.text).toContain('Xem phản hồi cần xử lý: https://app.ludy.example/tiem-banh-a/social?tab=attention');
  });
});
