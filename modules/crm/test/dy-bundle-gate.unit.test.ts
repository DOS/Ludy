// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for CRM Dy Bundle deterministic gate filters and contract validators (#9313).
import { describe, expect, it } from 'vitest';
import {
  DY_BUNDLE_DEBOUNCE_MINUTES,
  DY_BUNDLE_TTL_DAYS,
  hasAutoReplyHeaders,
  zConversationEvent,
  zDyBundleApproveInput,
  zDyBundleFacts,
  zDyBundleItems,
  zMcpProposeBundleInput,
} from '@ludy/kernel-contract';
import { dyInboundAutoFilter } from '../src/dy-bundle-gate.ts';

describe('crm dy-bundle deterministic gate (#9313)', () => {
  it('uses bounded TTL (14d) and per-deal/conversation debounce window (10m)', () => {
    expect(DY_BUNDLE_TTL_DAYS).toBe(14);
    expect(DY_BUNDLE_DEBOUNCE_MINUTES).toBe(10);
  });

  it('filters automated replies, mailing lists, newsletters, and no-reply senders deterministically', () => {
    expect(dyInboundAutoFilter({ isAutoReply: true })).toBe(true);
    expect(dyInboundAutoFilter({ fromBot: true })).toBe(true);

    expect(dyInboundAutoFilter({ headers: [{ key: 'Auto-Submitted', value: 'auto-replied' }] })).toBe(true);
    expect(dyInboundAutoFilter({ headers: [{ key: 'auto-submitted', value: 'auto-generated' }] })).toBe(true);
    expect(dyInboundAutoFilter({ headers: [{ key: 'Auto-Submitted', value: 'no' }] })).toBe(false);

    for (const prec of ['bulk', 'junk', 'list', 'auto_reply', 'bulk (newsletter)']) {
      expect(dyInboundAutoFilter({ headers: [{ key: 'Precedence', value: prec }] }), prec).toBe(true);
    }
    expect(dyInboundAutoFilter({ headers: [{ key: 'Precedence', value: 'first-class' }] })).toBe(false);

    for (const header of ['List-Id', 'List-Unsubscribe', 'X-Autoreply', 'X-Autorespond']) {
      expect(dyInboundAutoFilter({ headers: [{ key: header, value: '<list.example.com>' }] }), header).toBe(true);
    }

    expect(dyInboundAutoFilter({ headers: [{ key: 'X-Auto-Response-Suppress', value: 'OOF, DR' }] })).toBe(true);
    expect(dyInboundAutoFilter({ headers: [{ key: 'X-Auto-Response-Suppress', value: 'None' }] })).toBe(false);

    for (const addr of [
      'noreply@vendor.test',
      'no-reply@vendor.test',
      'No_Reply+abc@vendor.test',
      'donotreply@bank.test',
      'do-not-reply@erp.test',
      'mailer-daemon@mx.example.com',
      'postmaster@mx.example.com',
      'bounces+123@esp.example.com',
      'notifications@saas.example.com',
      'auto-reply@support.example.com',
    ]) {
      expect(dyInboundAutoFilter({ senderAddress: addr }), addr).toBe(true);
    }

    for (const human of ['lan.nguyen@khachhang.test', 'sales@partner.test', 'bao.tran@example.com']) {
      expect(dyInboundAutoFilter({ senderAddress: human }), human).toBe(false);
    }
  });

  it('validates bundle item, approve, and MCP propose schemas strictly', () => {
    expect(zDyBundleItems.safeParse({ dealNote: null, replyDraft: null, proposedTask: null }).success).toBe(false);
    expect(
      zDyBundleItems.safeParse({
        dealNote: { summary: 'Khach hoi chiet khau don 100 hop', nextStep: 'Gui bang gia si', dueOn: '2030-01-15' },
        replyDraft: null,
        proposedTask: null,
      }).success,
    ).toBe(true);

    const id = '00000000-0000-4000-8000-000000000010';
    const snapToken = `dy_snap_v1:${'a'.repeat(64)}`;
    expect(
      zDyBundleApproveInput.safeParse({
        bundleId: id,
        applyItems: ['deal_note', 'reply_draft'],
        edits: {
          dealNote: { summary: 'Da chinh sua tom tat', nextStep: 'Goi lai 14h', dueOn: '2030-01-16' },
        },
      }).success,
    ).toBe(true);
    expect(zDyBundleApproveInput.safeParse({ bundleId: id, applyItems: [] }).success).toBe(false);

    expect(
      zMcpProposeBundleInput.safeParse({
        dealId: id,
        sourceKind: 'meeting_published',
        sourceId: id,
        sourceSnapshotToken: snapToken,
        idempotencyKey: 'agent-run-1',
        agent_run_ref: 'run_abc_123',
        wake_event_id: 'wake_evt_456',
        proposedTask: { title: 'Gui hop dong mau', description: null, dueOn: null },
      }).success,
    ).toBe(true);
    expect(
      zMcpProposeBundleInput.safeParse({
        dealId: id,
        sourceKind: 'meeting_published',
        sourceId: id,
        sourceSnapshotToken: '   ',
        idempotencyKey: 'agent-run-1',
        proposedTask: { title: 'Whitespace snapshot token must fail', description: null, dueOn: null },
      }).success,
    ).toBe(false);
    expect(
      zMcpProposeBundleInput.safeParse({
        dealId: id,
        sourceKind: 'meeting_published',
        sourceId: id,
        idempotencyKey: 'agent-run-1',
        proposedTask: { title: 'Missing snapshot token must fail', description: null, dueOn: null },
      }).success,
    ).toBe(false);
    expect(
      zMcpProposeBundleInput.safeParse({
        dealId: id,
        sourceKind: 'meeting_published',
        sourceId: id,
        sourceSnapshotToken: snapToken,
        idempotencyKey: 'agent-run-1',
      }).success,
    ).toBe(false);
  });

  it('validates and evaluates auto-reply headers on zConversationEvent (#9691)', () => {
    expect(hasAutoReplyHeaders([{ key: 'Auto-Submitted', value: 'auto-replied' }])).toBe(true);
    expect(hasAutoReplyHeaders([{ key: 'Auto-Submitted', value: 'no' }])).toBe(false);
    expect(hasAutoReplyHeaders([{ key: 'Precedence', value: 'bulk (mailer)' }])).toBe(true);
    expect(hasAutoReplyHeaders([{ key: 'X-Auto-Response-Suppress', value: 'OOF, DR' }])).toBe(true);
    expect(hasAutoReplyHeaders([{ key: 'X-Auto-Response-Suppress', value: 'None' }])).toBe(false);

    const baseEvent = {
      kind: 'email',
      threadId: '<m1@khach.test>',
      messageId: '<m1@khach.test>',
      direction: 'in',
      contact: { id: 'lan@khach.test', name: 'Lan' },
      text: 'Out of office until Monday',
      at: '2026-12-18T10:00:00.000Z',
    };
    expect(
      zConversationEvent.safeParse({
        ...baseEvent,
        isAutoReply: true,
        autoReplyHeaders: [{ key: 'X-Auto-Response-Suppress', value: 'OOF, DR' }],
      }).success,
    ).toBe(true);
    expect(
      zConversationEvent.safeParse({
        ...baseEvent,
        autoReplyHeaders: [{ key: 'X-Random-Header', value: 'foo' }],
      }).success,
    ).toBe(false);
  });

  it('validates optional ISO-4217 currency on zDyBundleFacts deal and quote (#11656)', () => {
    const baseFacts = {
      sourceKind: 'meeting_published' as const,
      deal: {
        title: 'US Retainer',
        stage: 'Proposal',
        amount: '1250.50',
        expectedClose: '2026-12-31',
        contactName: 'Acme Buyer',
      },
      conversationId: null,
      meeting: null,
      inbound: null,
      quote: {
        label: 'BG-2026-0001',
        total: '500.00',
        validUntil: '2026-12-31',
      },
    };
    expect(zDyBundleFacts.safeParse(baseFacts).success).toBe(true);
    expect(
      zDyBundleFacts.safeParse({
        ...baseFacts,
        deal: { ...baseFacts.deal, currency: 'USD' },
        quote: { ...baseFacts.quote, currency: 'EUR' },
      }).success,
    ).toBe(true);
    expect(
      zDyBundleFacts.safeParse({
        ...baseFacts,
        deal: { ...baseFacts.deal, currency: 'usd' },
      }).success,
    ).toBe(false);
    expect(
      zDyBundleFacts.safeParse({
        ...baseFacts,
        quote: { ...baseFacts.quote, currency: 'USDT' },
      }).success,
    ).toBe(false);
  });
});
