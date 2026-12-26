// SPDX-License-Identifier: AGPL-3.0-only
// Ephemeral server-side holding for multi-account OAuth grants awaiting user Page/account selection (#9012).
// Credentials are sealed immediately via CredentialBroker before storage; plaintext tokens never persist here or
// travel to the browser, and each selectionId is strictly bound to (orgId, userId, provider) and single-use.
import { randomUUID } from 'node:crypto';
import type { OAuthCandidateBillingWarning } from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';

export const OAUTH_PENDING_SELECTION_TTL_MS = 10 * 60 * 1000;
export const OAUTH_PENDING_SELECTION_MAX_ENTRIES = 2_000;
// Pictures of the accounts waiting to be picked (#12694): how many validated data URLs (at most 128 KB each) all selections
// together keep in memory, and how many downloads run at once for one selection and for the whole process.
export const OAUTH_SELECTION_AVATAR_MAX_CACHED = 256;
export const OAUTH_SELECTION_AVATAR_CONCURRENCY = 4;
export const OAUTH_SELECTION_AVATAR_TOTAL_CONCURRENCY = 16;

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

// An account the user picked, with its picture when the picker already downloaded and validated it.
export type ChosenPendingAccount = SealedPendingAccount & { avatarDataUrl?: string };

export interface OAuthPendingSelectionStoreOptions {
  ttlMs?: number;
  maxEntries?: number;
  maxCachedAvatars?: number;
  now?: () => number;
}

interface StoredSelection {
  orgId: string;
  userId: string;
  provider: string;
  expiresAtMs: number;
  consumed: boolean;
  accountsByExternalId: Map<string, SealedPendingAccount> | null;
  // Validated pictures by account; null for one that could not be loaded, so it is asked for once per selection.
  avatars: Map<string, string | null>;
  avatarLoads: Map<string, Promise<string | null>>;
  avatarGate: Gate;
}

// Runs at most `max` tasks at once; the others wait their turn in order.
class Gate {
  private readonly max: number;
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(max: number) {
    this.max = max;
  }

  async acquire<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active += 1;
    try {
      return await task();
    } finally {
      // The place goes straight to the next in line, or is given back.
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}

export class OAuthPendingSelectionStore {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxCachedAvatars: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, StoredSelection>();
  private readonly avatarGate = new Gate(OAUTH_SELECTION_AVATAR_TOTAL_CONCURRENCY);
  // The pictures held, oldest first, so the cap drops the oldest one.
  private cachedAvatars: { entry: StoredSelection; externalAccountId: string }[] = [];

  constructor(options: OAuthPendingSelectionStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? OAUTH_PENDING_SELECTION_TTL_MS;
    this.maxEntries = options.maxEntries ?? OAUTH_PENDING_SELECTION_MAX_ENTRIES;
    this.maxCachedAvatars = options.maxCachedAvatars ?? OAUTH_SELECTION_AVATAR_MAX_CACHED;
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
      avatars: new Map(),
      avatarLoads: new Map(),
      avatarGate: new Gate(OAUTH_SELECTION_AVATAR_CONCURRENCY),
    });
    return { selectionId, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  consume(params: { selectionId: string; orgId: string; userId: string; provider: string; externalAccountIds: readonly string[] }): ChosenPendingAccount[] {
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
      this.drop(params.selectionId, entry);
      throw new DomainError('OAUTH_SELECTION_EXPIRED', 409, 'Phiên chọn tài khoản đã hết hạn, hãy kết nối lại');
    }
    if (entry.consumed || !entry.accountsByExternalId) {
      throw new DomainError('OAUTH_SELECTION_USED', 409, 'Phiên chọn tài khoản này đã được dùng, hãy kết nối lại');
    }
    if (params.externalAccountIds.length === 0) {
      throw new DomainError('OAUTH_SELECTION_ACCOUNT_INVALID', 400, 'Hãy chọn ít nhất một tài khoản để kết nối');
    }
    const chosen: ChosenPendingAccount[] = [];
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
      const avatarDataUrl = entry.avatars.get(id);
      chosen.push(avatarDataUrl ? { ...account, avatarDataUrl } : account);
    }
    // Atomically consume and release sealed credential envelopes immediately.
    entry.consumed = true;
    this.release(entry);
    this.pruneExpired(now);
    return chosen;
  }

  // The picture of one account waiting in the caller's own selection (#12694), as a validated raster data URL; null when there is
  // none to show. A selection that is unknown, expired, used, or another member's or org's answers the same null, so a caller learns
  // nothing about it. `download` is given only the address the provider returned for that account and must validate what it fetches.
  async avatar(
    params: { selectionId: string; orgId: string; userId: string; externalAccountId: string },
    download: (url: string) => Promise<string | null>,
  ): Promise<string | null> {
    const entry = this.entries.get(params.selectionId);
    if (!entry || entry.orgId !== params.orgId || entry.userId !== params.userId) return null;
    if (!this.isOpen(entry)) {
      if (!entry.consumed) this.drop(params.selectionId, entry);
      return null;
    }
    const id = params.externalAccountId;
    const url = entry.accountsByExternalId?.get(id)?.avatarUrl;
    if (!url) return null;
    const known = entry.avatars.get(id);
    if (known !== undefined) return known;
    const loading = entry.avatarLoads.get(id) ?? this.loadAvatar(entry, id, url, download);
    const dataUrl = await loading;
    // The selection may have been used or have expired while the picture was on its way.
    return this.isOpen(entry) ? dataUrl : null;
  }

  private loadAvatar(entry: StoredSelection, id: string, url: string, download: (url: string) => Promise<string | null>): Promise<string | null> {
    const load = entry.avatarGate
      .acquire(() => this.avatarGate.acquire(async () => (this.isOpen(entry) ? download(url) : null)))
      .catch(() => null)
      .then((dataUrl) => {
        entry.avatarLoads.delete(id);
        if (this.isOpen(entry)) this.keepAvatar(entry, id, dataUrl);
        return dataUrl;
      });
    entry.avatarLoads.set(id, load);
    return load;
  }

  private keepAvatar(entry: StoredSelection, externalAccountId: string, dataUrl: string | null): void {
    entry.avatars.set(externalAccountId, dataUrl);
    if (dataUrl === null) return;
    this.cachedAvatars.push({ entry, externalAccountId });
    while (this.cachedAvatars.length > this.maxCachedAvatars) {
      const oldest = this.cachedAvatars.shift();
      oldest?.entry.avatars.delete(oldest.externalAccountId);
    }
  }

  private isOpen(entry: StoredSelection): boolean {
    return !entry.consumed && entry.accountsByExternalId !== null && entry.expiresAtMs > this.now();
  }

  // Lets go of the sealed envelopes and the pictures of a selection nobody can use any more.
  private release(entry: StoredSelection): void {
    entry.accountsByExternalId = null;
    if (entry.avatars.size > 0) this.cachedAvatars = this.cachedAvatars.filter((held) => held.entry !== entry);
    entry.avatars.clear();
  }

  private drop(selectionId: string, entry: StoredSelection): void {
    this.entries.delete(selectionId);
    this.release(entry);
  }

  private pruneExpired(now: number): void {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAtMs <= now) {
        this.drop(id, entry);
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
      const oldest = this.entries.entries().next().value;
      if (oldest === undefined) break;
      this.drop(oldest[0], oldest[1]);
    }
  }
}
