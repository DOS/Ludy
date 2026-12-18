// SPDX-License-Identifier: AGPL-3.0-only
// Ephemeral server-side holding for multi-account OAuth grants awaiting user Page/account selection (#9012).
// Credentials are sealed immediately via CredentialBroker before storage; plaintext tokens never persist here or
// travel to the browser, and each selectionId is strictly bound to (orgId, userId, provider) and single-use.
import { randomUUID } from 'node:crypto';
import type { OAuthCandidateBillingWarning } from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';

export const OAUTH_PENDING_SELECTION_TTL_MS = 10 * 60 * 1000;
export const OAUTH_PENDING_SELECTION_MAX_ENTRIES = 2_000;

export interface SealedPendingAccount {
  provider: string;
  externalAccountId: string;
  displayName: string;
  scopes: string[];
  expiresAt: string | null;
  credential: {
    keyId: string;
    envelope: string;
  };
  grantedByHash?: string;
  placeId?: string;
  avatarUrl?: string;
  hasPaymentMethod?: boolean;
  billingWarning?: OAuthCandidateBillingWarning;
  oauthHub?: {
    slug: string;
    connectionId: string;
  };
}

export interface OAuthPendingSelectionStoreOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface StoredSelection {
  orgId: string;
  userId: string;
  provider: string;
  expiresAtMs: number;
  consumed: boolean;
  accountsByExternalId: Map<string, SealedPendingAccount> | null;
}

export class OAuthPendingSelectionStore {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, StoredSelection>();

  constructor(options: OAuthPendingSelectionStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? OAUTH_PENDING_SELECTION_TTL_MS;
    this.maxEntries = options.maxEntries ?? OAUTH_PENDING_SELECTION_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  create(params: { orgId: string; userId: string; provider: string; accounts: readonly SealedPendingAccount[] }): { selectionId: string; expiresAt: string } {
    const now = this.now();
    this.pruneExpired(now);
    this.ensureCapacity();
    const accountsByExternalId = new Map<string, SealedPendingAccount>();
    for (const account of params.accounts) {
      if (!accountsByExternalId.has(account.externalAccountId)) {
        accountsByExternalId.set(account.externalAccountId, account);
      }
    }
    const selectionId = randomUUID();
    const expiresAtMs = now + this.ttlMs;
    this.entries.set(selectionId, {
      orgId: params.orgId,
      userId: params.userId,
      provider: params.provider,
      expiresAtMs,
      consumed: false,
      accountsByExternalId,
    });
    return { selectionId, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  consume(params: { selectionId: string; orgId: string; userId: string; provider: string; externalAccountIds: readonly string[] }): SealedPendingAccount[] {
    const now = this.now();
    const entry = this.entries.get(params.selectionId);
    if (!entry) {
      throw new DomainError('OAUTH_SELECTION_INVALID', 400, 'Phiên chọn tài khoản không hợp lệ hoặc đã hết hạn, hãy kết nối lại');
    }
    // Verify org, user, and provider ownership before leaking expiry/replay state or mutating the entry.
    if (entry.orgId !== params.orgId || entry.userId !== params.userId || entry.provider !== params.provider) {
      throw new DomainError('OAUTH_SELECTION_INVALID', 400, 'Phiên chọn tài khoản không hợp lệ hoặc không phải của bạn, hãy kết nối lại');
    }
    if (entry.expiresAtMs <= now) {
      this.entries.delete(params.selectionId);
      throw new DomainError('OAUTH_SELECTION_EXPIRED', 409, 'Phiên chọn tài khoản đã hết hạn, hãy kết nối lại');
    }
    if (entry.consumed || !entry.accountsByExternalId) {
      throw new DomainError('OAUTH_SELECTION_USED', 409, 'Phiên chọn tài khoản này đã được dùng, hãy kết nối lại');
    }
    if (params.externalAccountIds.length === 0) {
      throw new DomainError('OAUTH_SELECTION_ACCOUNT_INVALID', 400, 'Hãy chọn ít nhất một tài khoản để kết nối');
    }
    const chosen: SealedPendingAccount[] = [];
    const seen = new Set<string>();
    for (const id of params.externalAccountIds) {
      if (seen.has(id)) {
        throw new DomainError('OAUTH_SELECTION_ACCOUNT_INVALID', 400, 'Danh sách tài khoản được chọn bị trùng lặp, hãy thử lại');
      }
      seen.add(id);
      const account = entry.accountsByExternalId.get(id);
      if (!account) {
        throw new DomainError('OAUTH_SELECTION_ACCOUNT_INVALID', 400, 'Tài khoản được chọn không thuộc lần cấp quyền này, hãy kết nối lại');
      }
      chosen.push(account);
    }
    // Atomically consume and release sealed credential envelopes immediately.
    entry.consumed = true;
    entry.accountsByExternalId = null;
    this.pruneExpired(now);
    return chosen;
  }

  private pruneExpired(now: number): void {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAtMs <= now) {
        this.entries.delete(id);
      }
    }
  }

  private ensureCapacity(): void {
    if (this.entries.size < this.maxEntries) return;
    for (const [id, entry] of this.entries) {
      if (entry.consumed) {
        this.entries.delete(id);
        if (this.entries.size < this.maxEntries) return;
      }
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}
