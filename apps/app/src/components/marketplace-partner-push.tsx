// SPDX-License-Identifier: AGPL-3.0-only
// The push line of a marketplace connection that runs on Ludy's OWN partner app (#5491, slice 4): there is no address to paste (the platform's app has one callback address that Ludy registered once), so the
// card only says that Ludy receives the marketplace's notifications for the seller and keeps reading every 15 minutes as a safety net. An owner or admin also sees when the last notification came (the status
// read never carries a key or an address: an app hook has none).
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type { MarketplaceConnection } from '@ludy/kernel-contract';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';

export function MarketplacePartnerPush({ connection, canManage }: { connection: MarketplaceConnection; canManage: boolean }) {
  const t = useTranslations('marketplaceConnections');
  const f = useFormat();
  const status = useQuery({ ...orpc.marketplace.connections.pushHook.queryOptions({ input: { id: connection.id } }), enabled: canManage });
  const seen = status.data?.exists === true ? status.data.lastSeenAt : null;
  return (
    <div className="mt-2 space-y-1 text-xs text-muted-foreground">
      <p>{t('partnerPushNote')}</p>
      {canManage && <p>{seen ? t('partnerPushLastSeen', { when: f.dateTime(seen) }) : t('partnerPushNoNotice')}</p>}
    </div>
  );
}
