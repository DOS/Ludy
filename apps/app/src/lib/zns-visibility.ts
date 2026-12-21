// SPDX-License-Identifier: AGPL-3.0-only
// Global mode CRM ZNS UI visibility (#11197):
// Zalo ZNS notices and controls are Vietnam-specific and hidden for global orgs unless
// the org already has an active Zalo OA channel configured.
import { useQuery } from '@tanstack/react-query';
import type { LocalizationPack } from '@ludy/kernel-contract';
import { orpc } from './api.ts';

export interface ZnsChannelSummary {
  readonly provider: string;
  readonly status: string;
}

export function hasActiveZaloOaChannel(channels: readonly ZnsChannelSummary[] | undefined): boolean {
  return (channels ?? []).some((c) => c.provider === 'zalo_oa' && c.status === 'active');
}

export function isZaloZnsVisible(
  localizationPack: LocalizationPack | string | null | undefined,
  channels: readonly ZnsChannelSummary[] | undefined,
): boolean {
  if (localizationPack !== 'global') return true;
  return hasActiveZaloOaChannel(channels);
}

export function useZaloZnsVisible(options?: {
  localizationPack?: LocalizationPack | string | null | undefined;
  channels?: readonly ZnsChannelSummary[] | undefined;
}): boolean {
  const org = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: options?.localizationPack === undefined,
    retry: false,
  });
  const localizationPack = options?.localizationPack !== undefined ? options.localizationPack : org.data?.localizationPack;
  const channels = useQuery({
    ...orpc.channels.list.queryOptions({ input: { includeMessaging: true } }),
    enabled: localizationPack === 'global' && options?.channels === undefined,
    retry: false,
  });
  return isZaloZnsVisible(localizationPack, options?.channels ?? channels.data);
}
