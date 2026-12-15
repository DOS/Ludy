// SPDX-License-Identifier: AGPL-3.0-only
// Worker-side channel real avatar sync runner (#9013): opens each active channel's sealed credential via
// ludy_worker-only kernel.channel.credential, resolves the current CDN avatar URL through the provider adapter,
// downloads safely via fetchChannelAvatarDataUrl, and stores the verified raster data URL via Runtime.execute().
import type { Publisher } from '@ludy/channel';
import { DomainError, type CredentialBroker, type Runtime, type SystemActor } from '@ludy/kernel-runtime';
import { fetchChannelAvatarDataUrl } from './channel-avatar-fetch.ts';

const ACTOR: SystemActor = { type: 'system', component: 'social.channel_avatars' };

interface SealedChannelCredential {
  provider: string;
  externalAccountId: string;
  keyId: string;
  envelope: string;
}

interface PendingChannelAvatar {
  connectionId: string;
  provider: string;
  externalAccountId: string;
}

export interface ChannelAvatarSyncDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  publishers: Readonly<Record<string, Publisher>>;
  downloadAvatar?: ((url: string) => Promise<string | null>) | undefined;
}

export interface ChannelAvatarSyncSummary {
  checked: number;
  synced: number;
  skipped: number;
  failed: number;
}

export async function runChannelAvatarSyncJob(
  deps: ChannelAvatarSyncDeps,
  orgId: string,
  connectionIds?: readonly string[],
): Promise<ChannelAvatarSyncSummary> {
  const options = { actor: ACTOR, orgId };
  const pending = await deps.runtime.query<PendingChannelAvatar[]>(
    'social.channel_avatars.pending',
    connectionIds && connectionIds.length > 0 ? { connectionIds } : {},
    options,
  );
  if (pending.length === 0) {
    return { checked: 0, synced: 0, skipped: 0, failed: 0 };
  }

  const download = deps.downloadAvatar ?? fetchChannelAvatarDataUrl;
  let synced = 0;
  let skipped = 0;
  let failed = 0;

  for (const item of pending) {
    const publisher = deps.publishers[item.provider];
    if (!publisher?.avatarUrl) {
      skipped += 1;
      continue;
    }
    try {
      const sealed = await deps.runtime.query<SealedChannelCredential>(
        'kernel.channel.credential',
        { connectionId: item.connectionId },
        options,
      );
      const secret = deps.broker.open(
        { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
        { orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
      );
      const avatarUrl = await publisher.avatarUrl({ externalAccountId: item.externalAccountId, secret });
      if (!avatarUrl) {
        await deps.runtime.execute(
          'social.channel.set_avatar',
          { connectionId: item.connectionId, avatarDataUrl: null },
          options,
        );
        skipped += 1;
        continue;
      }
      const avatarDataUrl = await download(avatarUrl);
      if (!avatarDataUrl) {
        await deps.runtime.execute(
          'social.channel.set_avatar',
          { connectionId: item.connectionId, avatarDataUrl: null, preserveExisting: true },
          options,
        );
        failed += 1;
        continue;
      }
      await deps.runtime.execute(
        'social.channel.set_avatar',
        { connectionId: item.connectionId, avatarDataUrl },
        options,
      );
      synced += 1;
    } catch (error) {
      failed += 1;
      console.warn(
        `[social-channel-avatar] channel ${item.connectionId.slice(0, 8)} sync failed: ${error instanceof DomainError ? error.code : 'error'}`,
      );
    }
  }

  return { checked: pending.length, synced, skipped, failed };
}
