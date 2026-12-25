// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR/DOM tests for Wave 50C Slice 171 (#12861): Per-Signer Delivery Channel & Signing Link Health Card.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { SignerDeliveryHealthCard } from '../src/components/sign/signer-delivery-health-card.tsx';
import {
  buildSafeDeliveryStatusSummary,
  computeDeliveryValidityWindow,
  computeSignerDeliveryHealth,
  isDeliveryHealthEligibleStatus,
  resolveSignerDeliveryChannel,
  resolveSignerLastActivity,
  type SignerDeliveryHealthInputSigner,
} from '../src/features/sign/signer-delivery-health.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const NOW_MS = Date.parse('2026-12-25T05:00:00.000Z'); // 12:00 ICT on 25/12/2026

function renderCard(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

function makeSigner(overrides: Partial<SignerDeliveryHealthInputSigner> = {}): SignerDeliveryHealthInputSigner {
  return {
    id: 'signer-1',
    name: 'Nguyen Van An',
    roleLabel: 'Ben B',
    signerRole: 'signer',
    routingOrder: 1,
    deliveryMode: 'link',
    email: 'an@example.vn',
    phone: '0901234567',
    status: 'pending',
    requireEmailOtp: false,
    viewedAt: null,
    signedAt: null,
    declinedAt: null,
    otpVerifiedAt: null,
    tokenLastRemindedAt: null,
    lastAutoRemindedAt: null,
    preExpiryRemindStatus: null,
    ...overrides,
  };
}

function collectLeafStrings(obj: unknown, prefix = ''): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  if (typeof obj === 'string') {
    out.push({ key: prefix, value: obj });
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      const nextKey = prefix ? `${prefix}.${k}` : k;
      out.push(...collectLeafStrings(v, nextKey));
    }
  }
  return out;
}

describe('signer-delivery-health helper (#12861)', () => {
  it('enables health card only on sent and in_progress envelopes', () => {
    expect(isDeliveryHealthEligibleStatus('sent')).toBe(true);
    expect(isDeliveryHealthEligibleStatus('in_progress')).toBe(true);
    expect(isDeliveryHealthEligibleStatus('draft')).toBe(false);
    expect(isDeliveryHealthEligibleStatus('completed')).toBe(false);
    expect(isDeliveryHealthEligibleStatus('declined')).toBe(false);
    expect(isDeliveryHealthEligibleStatus('voided')).toBe(false);
    expect(isDeliveryHealthEligibleStatus('expired')).toBe(false);
  });

  it('computes sequential status pills (signed, viewed, next_in_order, waiting) and excludes cc from rows', () => {
    const signers: SignerDeliveryHealthInputSigner[] = [
      makeSigner({
        id: 's1',
        name: 'Tran Thi Bich',
        routingOrder: 1,
        deliveryMode: 'email',
        status: 'signed',
        signedAt: '2026-12-25T02:30:00.000Z', // 09:30 ICT
      }),
      makeSigner({
        id: 's2',
        name: 'Le Minh Chau',
        routingOrder: 2,
        deliveryMode: 'link',
        status: 'pending',
        tokenLastRemindedAt: '2026-12-25T03:15:00.000Z', // 10:15 ICT
      }),
      makeSigner({
        id: 's3',
        name: 'Pham Quoc Dung',
        routingOrder: 3,
        deliveryMode: 'email',
        status: 'waiting',
      }),
      makeSigner({
        id: 'cc1',
        name: 'Ke toan noi bo',
        signerRole: 'cc',
        routingOrder: 4,
        deliveryMode: 'email',
        status: 'pending',
      }),
    ];

    const model = computeSignerDeliveryHealth({
      envelopeTitle: 'Hop dong dich vu Q4',
      status: 'in_progress',
      routingMode: 'sequential',
      sourceKind: 'manual',
      expiresAt: '2026-12-27T05:00:00.000Z',
      signers,
      canManageLinks: true,
      locale: 'vi',
      nowMs: NOW_MS,
    });

    expect(model.eligible).toBe(true);
    expect(model.totalActionable).toBe(3);
    expect(model.ccCount).toBe(1);
    expect(model.signedCount).toBe(1);
    expect(model.nextInOrderCount).toBe(1);
    expect(model.waitingCount).toBe(1);
    expect(model.confidentialSharingReminder).toBe(false);

    expect(model.rows.map((r) => [r.id, r.statusPill, r.channel, r.canCopyLink])).toEqual([
      ['s1', 'signed', 'email', false],
      ['s2', 'next_in_order', 'zalo_link', true],
      ['s3', 'waiting', 'email', false],
    ]);
    expect(model.rows[0]?.lastActivityIct).toBe('09:30 ICT, 25/12/2026');
    expect(model.rows[1]?.lastActivityIct).toBe('10:15 ICT, 25/12/2026');
    expect(model.rows[2]?.lastActivityIct).toBeNull();
  });

  it('classifies email, zalo_link, and in_person channels accurately', () => {
    expect(resolveSignerDeliveryChannel({ id: 'a', deliveryMode: 'email' })).toBe('email');
    expect(resolveSignerDeliveryChannel({ id: 'b', deliveryMode: 'link' })).toBe('zalo_link');
    expect(resolveSignerDeliveryChannel({ id: 'c', deliveryMode: 'in_person' })).toBe('in_person');
    expect(resolveSignerDeliveryChannel({ id: 'd', deliveryMode: 'link', inPerson: true })).toBe('in_person');
    expect(resolveSignerDeliveryChannel({ id: 'e', deliveryMode: 'email' }, 'e')).toBe('in_person');
  });

  it('selects the latest valid activity timestamp and formats in ICT for vi and en', () => {
    const signer = makeSigner({
      viewedAt: '2026-12-25T01:00:00.000Z',
      otpVerifiedAt: '2026-12-25T03:45:00.000Z',
      tokenLastRemindedAt: '2026-12-25T02:00:00.000Z',
    });

    const viActivity = resolveSignerLastActivity(signer, 'vi');
    expect(viActivity.kind).toBe('otp_verified');
    expect(viActivity.ictText).toBe('10:45 ICT, 25/12/2026');

    const enActivity = resolveSignerLastActivity(signer, 'en');
    expect(enActivity.kind).toBe('otp_verified');
    expect(enActivity.ictText).toBe('2026-12-25 10:45 ICT');

    const preExpiryOnly = resolveSignerLastActivity(
      makeSigner({ preExpiryRemindedAt: '2026-12-25T04:20:00.000Z' }),
      'vi',
    );
    expect(preExpiryOnly.kind).toBe('reminded');
    expect(preExpiryOnly.ictText).toBe('11:20 ICT, 25/12/2026');
  });

  it('marks all tied-order active sequential signers as next_in_order (pending+pending and viewed+pending)', () => {
    const pendingTie = computeSignerDeliveryHealth({
      envelopeTitle: 'Hop dong dong ky',
      status: 'sent',
      routingMode: 'sequential',
      sourceKind: 'manual',
      signers: [
        makeSigner({ id: 's1', routingOrder: 1, status: 'pending' }),
        makeSigner({ id: 's2', routingOrder: 1, status: 'pending' }),
        makeSigner({ id: 's3', routingOrder: 2, status: 'waiting' }),
      ],
      canManageLinks: true,
      locale: 'en',
      nowMs: NOW_MS,
    });
    expect(pendingTie.nextInOrderCount).toBe(2);
    expect(pendingTie.waitingCount).toBe(1);
    expect(pendingTie.rows.map((r) => [r.id, r.statusPill, r.isCurrentTurn])).toEqual([
      ['s1', 'next_in_order', true],
      ['s2', 'next_in_order', true],
      ['s3', 'waiting', false],
    ]);

    const viewedAndPendingTie = computeSignerDeliveryHealth({
      envelopeTitle: 'Hop dong dong ky',
      status: 'in_progress',
      routingMode: 'sequential',
      sourceKind: 'manual',
      signers: [
        makeSigner({ id: 's1', routingOrder: 1, status: 'viewed', viewedAt: '2026-12-25T03:00:00.000Z' }),
        makeSigner({ id: 's2', routingOrder: 1, status: 'pending' }),
        makeSigner({ id: 's3', routingOrder: 2, status: 'waiting' }),
      ],
      canManageLinks: true,
      locale: 'en',
      nowMs: NOW_MS,
    });
    expect(viewedAndPendingTie.viewedCount).toBe(1);
    expect(viewedAndPendingTie.nextInOrderCount).toBe(1);
    expect(viewedAndPendingTie.waitingCount).toBe(1);
    expect(viewedAndPendingTie.rows.map((r) => [r.id, r.statusPill, r.isCurrentTurn])).toEqual([
      ['s1', 'viewed', true],
      ['s2', 'next_in_order', true],
      ['s3', 'waiting', false],
    ]);
  });

  it('computes validity window states cleanly (hours, days, expired, none)', () => {
    expect(computeDeliveryValidityWindow(null, 'vi', NOW_MS).kind).toBe('none');
    expect(computeDeliveryValidityWindow('2026-12-24T00:00:00.000Z', 'vi', NOW_MS).kind).toBe('expired');

    const hours = computeDeliveryValidityWindow('2026-12-25T11:30:00.000Z', 'en', NOW_MS);
    expect(hours.kind).toBe('hours');
    expect(hours.hoursRemaining).toBe(7);
    expect(hours.isExpiringSoon).toBe(true);

    const days = computeDeliveryValidityWindow('2026-12-30T05:00:00.000Z', 'en', NOW_MS);
    expect(days.kind).toBe('days');
    expect(days.daysRemaining).toBe(5);
    expect(days.isExpiringSoon).toBe(false);
  });

  it('flags confidential documents and blocks safe group status summary for hr_contract and meeting_minutes', () => {
    const hrModel = computeSignerDeliveryHealth({
      envelopeTitle: 'Hop dong lao dong',
      status: 'sent',
      routingMode: 'parallel',
      sourceKind: 'hr_contract',
      signers: [makeSigner({ id: 's1', status: 'viewed', viewedAt: '2026-12-25T04:00:00.000Z' })],
      canManageLinks: true,
      locale: 'vi',
      nowMs: NOW_MS,
    });

    expect(hrModel.confidentialSharingReminder).toBe(true);
    expect(buildSafeDeliveryStatusSummary({ envelopeTitle: 'Hop dong lao dong', model: hrModel, locale: 'vi' })).toEqual({
      allowed: false,
      text: '',
    });

    const regularModel = computeSignerDeliveryHealth({
      envelopeTitle: 'Bao gia dich vu',
      status: 'sent',
      routingMode: 'parallel',
      sourceKind: 'quote',
      expiresAt: '2026-12-28T05:00:00.000Z',
      signers: [makeSigner({ id: 's1', name: 'Vo Thi Hoa', status: 'viewed', viewedAt: '2026-12-25T04:00:00.000Z' })],
      canManageLinks: true,
      locale: 'en',
      nowMs: NOW_MS,
    });

    const summary = buildSafeDeliveryStatusSummary({
      envelopeTitle: 'Bao gia dich vu',
      model: regularModel,
      locale: 'en',
    });
    expect(summary.allowed).toBe(true);
    expect(summary.text).toContain('Vo Thi Hoa (Zalo/Link): Viewed');
    expect(summary.text).toContain('2026-12-25 11:00 ICT');
    expect(summary.text).not.toContain('http://');
    expect(summary.text).not.toContain('https://');
  });

  it('gates canCopyLink when envelope is expired or signer is locked to another internal user', () => {
    const model = computeSignerDeliveryHealth({
      envelopeTitle: 'Test doc',
      status: 'sent',
      routingMode: 'parallel',
      sourceKind: 'manual',
      expiresAt: '2026-12-26T05:00:00.000Z',
      signers: [
        makeSigner({ id: 'other-user', userId: 'u-other', status: 'pending' }),
        makeSigner({ id: 'self-user', userId: 'u-me', status: 'pending' }),
      ],
      canManageLinks: true,
      currentUserId: 'u-me',
      locale: 'en',
      nowMs: NOW_MS,
    });

    expect(model.rows[0]?.canCopyLink).toBe(false);
    expect(model.rows[1]?.canCopyLink).toBe(true);
  });
});

describe('SignerDeliveryHealthCard SSR/DOM rendering (#12861)', () => {
  it('renders nothing on draft or completed envelopes', () => {
    const draftHtml = renderCard(
      <SignerDeliveryHealthCard
        orgSlug="demo"
        envelopeId="env-1"
        envelopeTitle="HD 01"
        status="draft"
        routingMode="parallel"
        signers={[makeSigner()]}
        canManageLinks
        nowMs={NOW_MS}
      />,
    );
    expect(draftHtml).toBe('');

    const completedHtml = renderCard(
      <SignerDeliveryHealthCard
        orgSlug="demo"
        envelopeId="env-1"
        envelopeTitle="HD 01"
        status="completed"
        routingMode="parallel"
        signers={[makeSigner({ status: 'signed' })]}
        canManageLinks
        nowMs={NOW_MS}
      />,
    );
    expect(completedHtml).toBe('');
  });

  it('renders per-signer pills, channels, ICT timestamps, min-h-11 targets, and wrapping classes on sent envelopes', () => {
    const html = renderCard(
      <SignerDeliveryHealthCard
        orgSlug="demo"
        envelopeId="env-2"
        envelopeTitle="Hop dong cung cap dich vu"
        status="in_progress"
        routingMode="sequential"
        sourceKind="manual"
        expiresAt="2026-12-27T05:00:00.000Z"
        signers={[
          makeSigner({
            id: 's1',
            name: 'Nguyen Van An',
            deliveryMode: 'email',
            status: 'signed',
            routingOrder: 1,
            signedAt: '2026-12-25T02:00:00.000Z',
          }),
          makeSigner({
            id: 's2',
            name: 'Tran Thi Binh With Very Long Vietnamese Company Name',
            deliveryMode: 'link',
            status: 'viewed',
            routingOrder: 2,
            viewedAt: '2026-12-25T04:15:00.000Z',
          }),
          makeSigner({
            id: 's3',
            name: 'Le Hoang Cuong',
            deliveryMode: 'in_person',
            status: 'waiting',
            routingOrder: 3,
          }),
        ]}
        canManageLinks
        onCopySignerLink={() => undefined}
        nowMs={NOW_MS}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="signer-delivery-health-card"');
    expect(html).toContain('data-testid="signer-delivery-status-s1"');
    expect(html).toContain('Đã ký');
    expect(html).toContain('Đã xem');
    expect(html).toContain('Đang chờ');
    expect(html).toContain('Zalo/Liên kết');
    expect(html).toContain('Ký trực tiếp');
    expect(html).toContain('09:00 ICT, 25/12/2026');
    expect(html).toContain('11:15 ICT, 25/12/2026');
    expect(html).toContain('Còn 2 ngày');
    expect(html).toContain('data-testid="signer-delivery-copy-summary"');
    expect(html).toContain('data-testid="signer-delivery-copy-link-s2"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('[overflow-wrap:anywhere]');
  });

  it('renders confidential sharing reminder and hides group status summary button for hr_contract', () => {
    const html = renderCard(
      <SignerDeliveryHealthCard
        orgSlug="demo"
        envelopeId="env-hr"
        envelopeTitle="Hop dong lao dong"
        status="sent"
        routingMode="parallel"
        sourceKind="hr_contract"
        signers={[makeSigner({ id: 's1', status: 'pending', preExpiryRemindStatus: 'bounced', deliveryMode: 'email' })]}
        canManageLinks
        onCopySignerLink={() => undefined}
        nowMs={NOW_MS}
      />,
      'en',
    );

    expect(html).toContain('data-testid="signer-delivery-confidential-reminder"');
    expect(html).toContain('Confidential document sharing reminder');
    expect(html).not.toContain('data-testid="signer-delivery-copy-summary"');
    expect(html).toContain('data-testid="signer-delivery-issue-s1"');
    expect(html).toContain('Email delivery issue');
  });
});

describe('sign.deliveryHealth i18n parity & hygiene (#12861)', () => {
  it('maintains exact EN/VI key parity, <= 140 chars per key, and zero em/en dashes', () => {
    const enLeaves = collectLeafStrings(en.sign.deliveryHealth);
    const viLeaves = collectLeafStrings(vi.sign.deliveryHealth);

    expect(enLeaves.length).toBeGreaterThan(20);
    expect(enLeaves.map((x) => x.key)).toEqual(viLeaves.map((x) => x.key));

    for (const entry of [...enLeaves, ...viLeaves]) {
      expect(entry.value.trim().length, `empty i18n key: ${entry.key}`).toBeGreaterThan(0);
      expect(entry.value.length, `i18n key exceeds 140 chars: ${entry.key}`).toBeLessThanOrEqual(140);
      expect(entry.value, `em/en dash found in ${entry.key}`).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
