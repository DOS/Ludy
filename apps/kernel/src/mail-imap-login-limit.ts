// SPDX-License-Identifier: AGPL-3.0-only
// Rate-limit budget for live IMAP/SMTP logins during mailbox connect/reconnect (#13946).
// Mirrors BlueskyLoginBudget: caps attempts per member, per org, and per normalized (host, username) target
// in process memory so Ludy cannot be used to brute-force or lock out third-party mail accounts.
import { RateLimiter } from './rate-limit.ts';

export interface MailImapLoginBudgetOptions {
  perUserPerMinute?: number;
  perOrgPerMinute?: number;
  perTargetPerMinute?: number;
  now?: () => number;
}

export type MailImapLoginTicket =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number; reason: 'user' | 'org' | 'target' };

export class MailImapLoginBudget {
  private readonly userLimiter: RateLimiter;
  private readonly orgLimiter: RateLimiter;
  private readonly targetLimiter: RateLimiter;

  constructor(options: MailImapLoginBudgetOptions = {}) {
    const now = options.now ?? Date.now;
    this.userLimiter = new RateLimiter({ perMinute: options.perUserPerMinute ?? 3, now });
    this.orgLimiter = new RateLimiter({ perMinute: options.perOrgPerMinute ?? 10, now });
    this.targetLimiter = new RateLimiter({ perMinute: options.perTargetPerMinute ?? 3, now });
  }

  /**
   * Reserves one login attempt for this member/org and the given normalized IMAP/SMTP target keys
   * (for example `imap.example.com:alice`). Checks every bucket before consuming any slot.
   */
  take(orgId: string, userId: string, rawTargets: readonly string[]): MailImapLoginTicket {
    const targets = [...new Set(rawTargets.map((t) => t.trim().toLowerCase()).filter(Boolean))];
    const userKey = `${orgId}:${userId}`;
    const checks: Array<{ reason: 'user' | 'org' | 'target'; limiter: RateLimiter; key: string }> = [
      { reason: 'user', limiter: this.userLimiter, key: userKey },
      { reason: 'org', limiter: this.orgLimiter, key: orgId },
      ...targets.map((key) => ({ reason: 'target' as const, limiter: this.targetLimiter, key })),
    ];
    for (const c of checks) {
      const seen = c.limiter.peek(c.key);
      if (!seen.allowed) return { allowed: false, retryAfterSeconds: seen.retryAfterSeconds, reason: c.reason };
    }
    for (const c of checks) {
      const taken = c.limiter.take(c.key);
      if (!taken.allowed) return { allowed: false, retryAfterSeconds: taken.retryAfterSeconds, reason: c.reason };
    }
    return { allowed: true };
  }
}
