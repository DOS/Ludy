// SPDX-License-Identifier: AGPL-3.0-only
// Pure deliverability health and External API 7-day bounce/complaint guard helpers (#10875).
import type {
  EmailDeliverabilityStatus,
  EmailDmarcDisplayPolicy,
  EmailDmarcPolicy,
  EmailDomainStatus,
  EmailGuardPauseReason,
} from '@ludy/kernel-contract';

export const EMAIL_API_GUARD_WINDOW_DAYS = 7;
export const EMAIL_API_GUARD_MIN_SENT = 100;
export const EMAIL_API_GUARD_COMPLAINT_PAUSE_THRESHOLD = 0.003; // 0.3%
export const EMAIL_API_GUARD_HARD_BOUNCE_PAUSE_THRESHOLD = 0.05; // 5.0%
export const EMAIL_DELIVERABILITY_COMPLAINT_WARN_THRESHOLD = 0.001; // 0.1%
export const EMAIL_DELIVERABILITY_HARD_BOUNCE_WARN_THRESHOLD = 0.02; // 2.0%

export interface ApiGuardEvaluation {
  breached: boolean;
  pauseReason: EmailGuardPauseReason | null;
  complaintRate: number;
  hardBounceRate: number;
}

export function evaluateApiGuardRates(input: {
  sent: number;
  hardBounced: number;
  complained: number;
}): ApiGuardEvaluation {
  if (input.sent <= 0) {
    return { breached: false, pauseReason: null, complaintRate: 0, hardBounceRate: 0 };
  }
  const complaintRate = Math.min(1, Math.max(0, input.complained / input.sent));
  const hardBounceRate = Math.min(1, Math.max(0, input.hardBounced / input.sent));
  if (input.sent < EMAIL_API_GUARD_MIN_SENT) {
    return { breached: false, pauseReason: null, complaintRate, hardBounceRate };
  }
  const complaintBreached = complaintRate > EMAIL_API_GUARD_COMPLAINT_PAUSE_THRESHOLD;
  const bounceBreached = hardBounceRate > EMAIL_API_GUARD_HARD_BOUNCE_PAUSE_THRESHOLD;
  const pauseReason: EmailGuardPauseReason | null =
    complaintBreached && bounceBreached
      ? 'both'
      : complaintBreached
        ? 'complaint_rate'
        : bounceBreached
          ? 'hard_bounce_rate'
          : null;
  return {
    breached: pauseReason !== null,
    pauseReason,
    complaintRate,
    hardBounceRate,
  };
}

export function computeStreamDeliverabilityStatus(input: {
  pausedAt: string | null;
  complaintRate: number;
  hardBounceRate: number;
}): EmailDeliverabilityStatus {
  if (input.pausedAt !== null) return 'paused';
  if (
    input.complaintRate >= EMAIL_DELIVERABILITY_COMPLAINT_WARN_THRESHOLD ||
    input.hardBounceRate >= EMAIL_DELIVERABILITY_HARD_BOUNCE_WARN_THRESHOLD
  ) {
    return 'warning';
  }
  return 'healthy';
}

export function effectiveDmarcPolicy(
  dmarcPresent: boolean | null,
  dmarcPolicy: EmailDmarcPolicy | null,
): EmailDmarcDisplayPolicy {
  if (dmarcPolicy === 'none' || dmarcPolicy === 'quarantine' || dmarcPolicy === 'reject') {
    return dmarcPolicy;
  }
  if (dmarcPresent === true) {
    return 'none';
  }
  return 'missing';
}

export interface DefaultDomainCandidate {
  id: string;
  domain: string;
  status: EmailDomainStatus;
  isDefault: boolean;
  verifiedAt: Date | null;
  createdAt: Date;
}

export function effectiveDefaultDomainId(domains: readonly DefaultDomainCandidate[]): string | null {
  const verified = domains.filter((d) => d.status === 'verified');
  if (verified.length === 0) return null;
  verified.sort((a, b) => {
    const defDiff = Number(b.isDefault) - Number(a.isDefault);
    if (defDiff !== 0) return defDiff;
    const aVer = a.verifiedAt ? a.verifiedAt.getTime() : -Infinity;
    const bVer = b.verifiedAt ? b.verifiedAt.getTime() : -Infinity;
    if (bVer !== aVer) return bVer - aVer;
    const createdDiff = a.createdAt.getTime() - b.createdAt.getTime();
    if (createdDiff !== 0) return createdDiff;
    return a.domain.localeCompare(b.domain);
  });
  return verified[0]!.id;
}
