// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for open-core monthly eSign, outbound email, and active storage quota helpers
// (Issue #12738 Slice 1E, docs/plan/ludy-cloud-billing-entitlements.md Section 4.4).
import { describe, expect, it } from 'vitest';
import {
  OUTBOUND_EMAIL_QUOTA_EXEMPT_TEMPLATES,
  esignPublicQuotaExceededError,
  esignQuotaExceededError,
  isCommercialEmailQuotaExempt,
  outboundEmailQuotaExceededError,
  resolveSoftHardQuota,
  storageQuotaExceededError,
  vietnamMonthBounds,
  type ResourceQuotaSnapshotReader,
} from '@ludy/kernel';

const ORG_ID = '00000000-0000-4000-8000-000000000001';

describe('billing quotas helpers (#12738 Slice 1E)', () => {
  it('computes exact Asia/Ho_Chi_Minh calendar month bounds including Dec -> Jan rollover', () => {
    // 2026-12-31T17:30:00Z is 2027-01-01T00:30:00+07:00 in Vietnam.
    const rollover = vietnamMonthBounds(new Date('2026-12-31T17:30:00Z'));
    expect(rollover.period).toBe('2027-01');
    expect(rollover.start.toISOString()).toBe('2026-12-31T17:00:00.000Z');
    expect(rollover.nextStart.toISOString()).toBe('2027-01-31T17:00:00.000Z');

    // 2026-12-31T16:59:59Z is 2026-12-31T23:59:59+07:00 in Vietnam.
    const dec = vietnamMonthBounds(new Date('2026-12-31T16:59:59Z'));
    expect(dec.period).toBe('2026-12');
    expect(dec.start.toISOString()).toBe('2026-11-30T17:00:00.000Z');
    expect(dec.nextStart.toISOString()).toBe('2026-12-31T17:00:00.000Z');
  });

  it('resolves soft/hard quotas on fresh and stale snapshots and fails open on self_host/unavailable/errors', async () => {
    const freshReader: ResourceQuotaSnapshotReader = async () => ({
      kind: 'fresh',
      snapshot: {
        quotas: {
          esignEnvelopesPerMonth: { soft: 25, hard: 40 },
          outboundEmailsPerMonth: { soft: 2000, hard: 3000 },
          storageBytes: { soft: 1024, hard: 2048 },
        },
      },
    });
    expect(await resolveSoftHardQuota(freshReader, ORG_ID, 'esignEnvelopesPerMonth')).toEqual({ soft: 25, hard: 40 });
    expect(await resolveSoftHardQuota(freshReader, ORG_ID, 'outboundEmailsPerMonth')).toEqual({ soft: 2000, hard: 3000 });
    expect(await resolveSoftHardQuota(freshReader, ORG_ID, 'storageBytes')).toEqual({ soft: 1024, hard: 2048 });

    const staleReader: ResourceQuotaSnapshotReader = async () => ({
      kind: 'stale',
      snapshot: { quotas: { storageBytes: { soft: null, hard: 5000 } } },
    });
    expect(await resolveSoftHardQuota(staleReader, ORG_ID, 'storageBytes')).toEqual({ soft: null, hard: 5000 });

    const selfHostReader: ResourceQuotaSnapshotReader = async () => ({ kind: 'self_host' });
    expect(await resolveSoftHardQuota(selfHostReader, ORG_ID, 'esignEnvelopesPerMonth')).toBeNull();

    const unavailableReader: ResourceQuotaSnapshotReader = async () => ({ kind: 'unavailable', reason: 'timeout' });
    expect(await resolveSoftHardQuota(unavailableReader, ORG_ID, 'outboundEmailsPerMonth')).toBeNull();

    const throwingReader: ResourceQuotaSnapshotReader = async () => {
      throw new Error('network error');
    };
    expect(await resolveSoftHardQuota(throwingReader, ORG_ID, 'storageBytes')).toBeNull();
    expect(await resolveSoftHardQuota(undefined, ORG_ID, 'storageBytes')).toBeNull();

    const unboundedReader: ResourceQuotaSnapshotReader = async () => ({
      kind: 'fresh',
      snapshot: { quotas: { esignEnvelopesPerMonth: { soft: null, hard: null } } },
    });
    expect(await resolveSoftHardQuota(unboundedReader, ORG_ID, 'esignEnvelopesPerMonth')).toBeNull();
  });

  it('exempts stream=system and security-critical OTP/verification/abuse templates from commercial email quotas', () => {
    expect(isCommercialEmailQuotaExempt('system', 'kernel.member.invite', 'kernel.member.invite.create')).toBe(true);
    expect(isCommercialEmailQuotaExempt('system', 'any.future.system.mail')).toBe(true);
    for (const tpl of OUTBOUND_EMAIL_QUOTA_EXEMPT_TEMPLATES) {
      expect(isCommercialEmailQuotaExempt('transactional', tpl)).toBe(true);
    }
    expect(isCommercialEmailQuotaExempt('transactional', 'sign.direct_otp')).toBe(true);
    expect(isCommercialEmailQuotaExempt('transactional', 'notes.wiki_otp')).toBe(true);
    expect(isCommercialEmailQuotaExempt('transactional', 'sign.invite', 'sign.envelope.send')).toBe(true);
    expect(isCommercialEmailQuotaExempt('transactional', 'sign.delegated')).toBe(true);
    expect(isCommercialEmailQuotaExempt('transactional', 'sign.completed')).toBe(true);
    expect(isCommercialEmailQuotaExempt('marketing', 'email.campaign', 'email.campaign')).toBe(false);
    expect(isCommercialEmailQuotaExempt('transactional', 'email.api_v1', 'email.api_v1')).toBe(false);
    expect(isCommercialEmailQuotaExempt('transactional', 'crm.quote', 'crm.quote.send')).toBe(false);
  });

  it('builds typed 403 QUOTA_EXCEEDED DomainErrors for all three resources', () => {
    const esign = esignQuotaExceededError(10, 10);
    expect(esign.code).toBe('QUOTA_EXCEEDED');
    expect(esign.status).toBe(403);
    expect(esign.details).toEqual({ resource: 'esign_envelopes', limit: 10, current: 10 });

    const esignPublic = esignPublicQuotaExceededError();
    expect(esignPublic.code).toBe('QUOTA_EXCEEDED');
    expect(esignPublic.status).toBe(403);
    expect(esignPublic.details).toEqual({ resource: 'esign_envelopes' });

    const email = outboundEmailQuotaExceededError(300, 300);
    expect(email.code).toBe('QUOTA_EXCEEDED');
    expect(email.status).toBe(403);
    expect(email.details).toEqual({ resource: 'outbound_emails', limit: 300, current: 300 });

    const storage = storageQuotaExceededError(2 * 1024 * 1024, 1500 * 1024, 1024 * 1024);
    expect(storage.code).toBe('QUOTA_EXCEEDED');
    expect(storage.status).toBe(403);
    expect(storage.details).toEqual({
      resource: 'storage_bytes',
      limit: 2 * 1024 * 1024,
      current: 1500 * 1024,
      requested: 1024 * 1024,
    });
  });
});
