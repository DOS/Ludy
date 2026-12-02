// SPDX-License-Identifier: AGPL-3.0-only
// A budget for AI drafting (#386): each draft is a paid model call, and the general /api limit (600 requests a minute
// per user by default) would let one member start hundreds. A member gets a few drafts a minute and one at a time; an
// org gets a few more a minute across its members. Kept synchronous in process memory (no DB round-trips or
// crash-stuck lease locks). When multiple API replicas share traffic (#6044), pass `replicas` (LUDY_API_REPLICAS) to
// scale per-minute buckets by `1 / replicas` (floored at 1); the 1-in-flight lock remains per replica, while Postgres
// AiMeter enforces cross-replica hard spend limits.
import { RateLimiter, type RateLimitDecision } from './rate-limit.ts';

export const DRAFT_BUDGET_REPLICAS_MAX = 100;

export interface DraftBudgetOptions {
  perUserPerMinute?: number | undefined;
  perOrgPerMinute?: number | undefined;
  replicas?: number | undefined;
  now?: (() => number) | undefined;
}

export type DraftTicket =
  | { allowed: true; release: () => void; refund?: () => void }
  | { allowed: false; retryAfterSeconds: number; reason: 'busy' | 'user' | 'org' };

export class DraftBudget {
  readonly replicas: number;
  readonly perUserPerMinute: number;
  readonly perOrgPerMinute: number;
  private readonly users: RateLimiter;
  private readonly orgs: RateLimiter;
  private readonly running = new Set<string>();

  constructor(options: DraftBudgetOptions = {}) {
    const replicas = options.replicas === undefined ? 1 : options.replicas;
    if (typeof replicas !== 'number' || !Number.isInteger(replicas) || replicas < 1 || replicas > DRAFT_BUDGET_REPLICAS_MAX) {
      throw new Error(`replicas must be an integer between 1 and ${DRAFT_BUDGET_REPLICAS_MAX}`);
    }
    const basePerUser = options.perUserPerMinute === undefined ? 6 : options.perUserPerMinute;
    if (typeof basePerUser !== 'number' || !Number.isInteger(basePerUser) || basePerUser < 1) {
      throw new Error('perUserPerMinute must be a positive integer');
    }
    const basePerOrg = options.perOrgPerMinute === undefined ? 30 : options.perOrgPerMinute;
    if (typeof basePerOrg !== 'number' || !Number.isInteger(basePerOrg) || basePerOrg < 1) {
      throw new Error('perOrgPerMinute must be a positive integer');
    }
    const now = options.now ?? Date.now;
    this.replicas = replicas;
    this.perUserPerMinute = Math.max(1, Math.floor(basePerUser / replicas));
    this.perOrgPerMinute = Math.max(1, Math.floor(basePerOrg / replicas));
    this.users = new RateLimiter({ perMinute: this.perUserPerMinute, now });
    this.orgs = new RateLimiter({ perMinute: this.perOrgPerMinute, now });
  }

  // One draft for this member of this org, or why not. A granted ticket is released when the draft is done, and refunded when deterministic checks skip the model call.
  take(orgId: string, userId: string): DraftTicket {
    const key = `${orgId}:${userId}`;
    if (this.running.has(key)) return { allowed: false, retryAfterSeconds: 5, reason: 'busy' };
    // Both budgets are looked at before either is spent: a draft the org's budget refuses costs the member nothing.
    const user: RateLimitDecision = this.users.peek(key);
    if (!user.allowed) return { allowed: false, retryAfterSeconds: user.retryAfterSeconds, reason: 'user' };
    const org: RateLimitDecision = this.orgs.peek(orgId);
    if (!org.allowed) return { allowed: false, retryAfterSeconds: org.retryAfterSeconds, reason: 'org' };
    // Nothing runs between the looks and the takes; a take can still be refused when a limiter's key map is full.
    const takenUser = this.users.take(key);
    if (!takenUser.allowed) return { allowed: false, retryAfterSeconds: takenUser.retryAfterSeconds, reason: 'user' };
    const takenOrg = this.orgs.take(orgId);
    if (!takenOrg.allowed) {
      this.users.refund(key);
      return { allowed: false, retryAfterSeconds: takenOrg.retryAfterSeconds, reason: 'org' };
    }
    this.running.add(key);
    let released = false;
    let refunded = false;
    return {
      allowed: true,
      refund: () => {
        if (refunded) return;
        refunded = true;
        this.users.refund(key);
        this.orgs.refund(orgId);
      },
      release: () => {
        if (released) return;
        released = true;
        this.running.delete(key);
      },
    };
  }
}
