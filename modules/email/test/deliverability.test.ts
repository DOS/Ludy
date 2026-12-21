// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for multi-domain default selection, DMARC policy parsing, and 7-day External API deliverability health guard (#10875).
import { describe, expect, it } from 'vitest';
import {
  EMAIL_API_GUARD_COMPLAINT_PAUSE_THRESHOLD,
  EMAIL_API_GUARD_HARD_BOUNCE_PAUSE_THRESHOLD,
  EMAIL_API_GUARD_MIN_SENT,
  computeStreamDeliverabilityStatus,
  effectiveDefaultDomainId,
  effectiveDmarcPolicy,
  evaluateApiGuardRates,
  type DefaultDomainCandidate,
} from '../src/deliverability.ts';
import { evaluateReads, parseDmarcPolicy, resolveFrom, type DomainFacts, type DomainReads, type SenderDomainState, type TxtAnswer } from '../src/domain.ts';

const KEY = Buffer.alloc(294, 'k').toString('base64');
const facts: DomainFacts = { domain: 'example.com', verifyToken: 'a1b2c3d4'.repeat(4), dkimSelector: 'ludy202611', dkimPublicKey: KEY };
const ok = (...values: string[]): TxtAnswer => ({ ok: true, values });
const allGood: DomainReads = {
  verify: ok(`ludy-verify=${facts.verifyToken}`),
  spf: ok('v=spf1 include:spf.provider.test ~all'),
  dkim: ok(`v=DKIM1; k=rsa; p=${KEY}`),
  dmarc: ok('v=DMARC1; p=quarantine; rua=mailto:dmarc@example.com'),
};

describe('parseDmarcPolicy and evaluateReads dmarcPolicy (#10875)', () => {
  it('parses single valid DMARC policy tag case-insensitively and returns null for missing, invalid, or duplicate records', () => {
    expect(parseDmarcPolicy(['v=DMARC1; p=none'])).toBe('none');
    expect(parseDmarcPolicy(['v=DMARC1; p=QUARANTINE; pct=50'])).toBe('quarantine');
    expect(parseDmarcPolicy(['v=DMARC1; p=reject; rua=mailto:dmarc@example.com'])).toBe('reject');
    expect(parseDmarcPolicy(['v=DMARC1; p=invalid'])).toBeNull();
    expect(parseDmarcPolicy(['v=DMARC1'])).toBeNull();
    expect(parseDmarcPolicy(['v=DMARC1; p=none', 'v=DMARC1; p=reject'])).toBeNull();
    expect(parseDmarcPolicy([])).toBeNull();
  });

  it('populates dmarcPolicy on evaluateReads and returns null when DMARC is absent or timed out', () => {
    expect(evaluateReads(allGood, facts, 'spf.provider.test').dmarcPolicy).toBe('quarantine');
    expect(evaluateReads({ ...allGood, dmarc: ok('v=DMARC1; p=reject') }, facts, null).dmarcPolicy).toBe('reject');
    expect(evaluateReads({ ...allGood, dmarc: ok() }, facts, null).dmarcPolicy).toBeNull();
    expect(evaluateReads({ ...allGood, dmarc: { ok: false } }, facts, null).dmarcPolicy).toBeNull();
  });

  it('maps display policy cleanly with effectiveDmarcPolicy', () => {
    expect(effectiveDmarcPolicy(true, 'reject')).toBe('reject');
    expect(effectiveDmarcPolicy(true, 'quarantine')).toBe('quarantine');
    expect(effectiveDmarcPolicy(true, 'none')).toBe('none');
    expect(effectiveDmarcPolicy(true, null)).toBe('none');
    expect(effectiveDmarcPolicy(false, null)).toBe('missing');
    expect(effectiveDmarcPolicy(null, null)).toBe('missing');
  });
});

describe('evaluateApiGuardRates and computeStreamDeliverabilityStatus (#10875)', () => {
  it('does not breach when zero messages were sent or when rates sit at or below strict > thresholds', () => {
    expect(evaluateApiGuardRates({ sent: 0, hardBounced: 0, complained: 0 })).toEqual({
      breached: false,
      pauseReason: null,
      complaintRate: 0,
      hardBounceRate: 0,
    });
    // Below minimum volume floor (99 < 100): rates are still reported for dashboard visibility, but guard does not pause.
    const belowFloor = evaluateApiGuardRates({ sent: EMAIL_API_GUARD_MIN_SENT - 1, hardBounced: 20, complained: 2 });
    expect(belowFloor.breached).toBe(false);
    expect(belowFloor.pauseReason).toBeNull();
    expect(belowFloor.hardBounceRate).toBeCloseTo(20 / 99, 5);
    expect(belowFloor.complaintRate).toBeCloseTo(2 / 99, 5);
    // Exact boundary at or above floor: 0.3% complaint and 5.0% hard bounce do not trip (strict >).
    const boundary = evaluateApiGuardRates({ sent: 1000, hardBounced: 50, complained: 3 });
    expect(boundary.complaintRate).toBe(EMAIL_API_GUARD_COMPLAINT_PAUSE_THRESHOLD);
    expect(boundary.hardBounceRate).toBe(EMAIL_API_GUARD_HARD_BOUNCE_PAUSE_THRESHOLD);
    expect(boundary.breached).toBe(false);
    expect(boundary.pauseReason).toBeNull();
  });

  it('detects complaint_rate, hard_bounce_rate, and both breaches cleanly', () => {
    expect(evaluateApiGuardRates({ sent: 100, hardBounced: 0, complained: 1 })).toMatchObject({
      breached: true,
      pauseReason: 'complaint_rate',
    });
    expect(evaluateApiGuardRates({ sent: 100, hardBounced: 6, complained: 0 })).toMatchObject({
      breached: true,
      pauseReason: 'hard_bounce_rate',
    });
    expect(evaluateApiGuardRates({ sent: 100, hardBounced: 6, complained: 1 })).toMatchObject({
      breached: true,
      pauseReason: 'both',
    });
  });

  it('classifies stream status into paused, warning, and healthy', () => {
    expect(computeStreamDeliverabilityStatus({ pausedAt: '2026-12-20T00:00:00Z', complaintRate: 0, hardBounceRate: 0 })).toBe('paused');
    expect(computeStreamDeliverabilityStatus({ pausedAt: null, complaintRate: 0.001, hardBounceRate: 0 })).toBe('warning');
    expect(computeStreamDeliverabilityStatus({ pausedAt: null, complaintRate: 0, hardBounceRate: 0.02 })).toBe('warning');
    expect(computeStreamDeliverabilityStatus({ pausedAt: null, complaintRate: 0.0005, hardBounceRate: 0.01 })).toBe('healthy');
  });
});

describe('effectiveDefaultDomainId and resolveFrom default preference (#10875)', () => {
  const candidate = (over: Partial<DefaultDomainCandidate> & { id: string; domain: string }): DefaultDomainCandidate => ({
    status: 'verified',
    isDefault: false,
    verifiedAt: new Date('2026-12-01T00:00:00Z'),
    createdAt: new Date('2026-12-01T00:00:00Z'),
    ...over,
  });

  it('prefers explicit isDefault verified domain over newer verified domains, then falls back to newest verified', () => {
    const domains = [
      candidate({ id: 'older', domain: 'older.vn', isDefault: true, verifiedAt: new Date('2026-11-01T00:00:00Z') }),
      candidate({ id: 'newer', domain: 'newer.vn', isDefault: false, verifiedAt: new Date('2026-12-10T00:00:00Z') }),
      candidate({ id: 'pending', domain: 'pending.vn', status: 'pending', isDefault: false, verifiedAt: null }),
    ];
    expect(effectiveDefaultDomainId(domains)).toBe('older');
    expect(effectiveDefaultDomainId(domains.map((d) => ({ ...d, isDefault: false })))).toBe('newer');
    expect(effectiveDefaultDomainId([candidate({ id: 'only-pending', domain: 'p.vn', status: 'pending', verifiedAt: null })])).toBeNull();
  });

  it('makes resolveFrom prefer explicit isDefault domain over alphabetical first domain for transactional and marketing', () => {
    const base = { orgName: 'Cong ty A', orgReplyTo: 'support@example.com', deploymentFrom: 'noreply@ludy.test' } as const;
    const domains: SenderDomainState[] = [
      { domain: 'a.vn', status: 'verified', spfOk: true, dkimOk: true, dmarcPresent: true, isDefault: false },
      { domain: 'z.vn', status: 'verified', spfOk: true, dkimOk: true, dmarcPresent: true, isDefault: true },
    ];
    expect(resolveFrom({ ...base, stream: 'transactional', domains })).toMatchObject({ ok: true, domain: 'z.vn' });
    expect(resolveFrom({ ...base, stream: 'marketing', domains })).toMatchObject({ ok: true, domain: 'z.vn' });
    // If the default domain lacks DMARC, marketing still skips it and picks the eligible non-default domain.
    const noDmarcDefault: SenderDomainState[] = [
      { domain: 'a.vn', status: 'verified', spfOk: true, dkimOk: true, dmarcPresent: true, isDefault: false },
      { domain: 'z.vn', status: 'verified', spfOk: true, dkimOk: true, dmarcPresent: false, isDefault: true },
    ];
    expect(resolveFrom({ ...base, stream: 'marketing', domains: noDmarcDefault })).toMatchObject({ ok: true, domain: 'a.vn' });
  });
});
