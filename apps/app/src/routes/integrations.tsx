// SPDX-License-Identifier: AGPL-3.0-only
// The "Tích hợp" (Integrations) section of Settings, with the finance module: where an org connects the company to the outside services its books work with. Today
// that is the bank feed (ADR-0039), the e-invoice provider (ADR-0044), the marketplaces (ADR-0045, #2519) and MISA AMIS Kế toán (#3875). Each card draws itself only where the deployment
// offers something to connect or the org already has a connection, and the section's heading shows only while one of them does.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId } from 'react';
import { useTranslations } from 'use-intl';
import { orpc } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { showsBankFeeds } from '../lib/bank-feeds.ts';
import { einvoiceCardShown } from '../lib/einvoice-connections.ts';
import { marketplaceCardShown } from '../lib/marketplace-connections.ts';
import { misaAmisCardShown } from '../lib/misa-amis-connections.ts';
import type { Role } from '../lib/members.ts';
import { BankFeedsCard } from './bank-feeds.tsx';
import { EInvoiceConnectionsCard } from './einvoice-connections.tsx';
import { MarketplaceConnectionsCard, PosConnectionsSection, usePosConnectionActions } from './marketplace-connections.tsx';
import { MisaAmisConnectionsCard } from './misa-amis-connections.tsx';
import { TingeeCollectionCard } from '../components/finance/tingee-collection-card.tsx';

export function IntegrationsSection({
  role,
  orgSlug,
  isGlobalPack = false,
  cardLayout = 'drawer',
}: {
  role: Role;
  orgSlug: string;
  isGlobalPack?: boolean | undefined;
  cardLayout?: 'drawer' | 'inline';
}) {
  const t = useTranslations('integrations');
  const headingId = useId();
  const bankConfig = getConfig().bankFeeds;
  const sandboxOffered = Boolean(bankConfig?.sandbox);
  const tingeeOffered = Boolean(bankConfig?.tingee);
  const sepayOffered = Boolean(bankConfig?.sepay);
  const wiseOffered = Boolean(bankConfig?.wise);
  const stripeOffered = Boolean(bankConfig?.stripe);
  const plaidOffered = Boolean(bankConfig?.plaid);
  const gocardlessOffered = Boolean(bankConfig?.gocardless);
  const globalBankOffered = wiseOffered || stripeOffered || plaidOffered || gocardlessOffered;
  const bank = showsBankFeeds(getConfig()) && (sandboxOffered || globalBankOffered || (!isGlobalPack && (tingeeOffered || sepayOffered)));
  // The same queries as the card's, so the answers are shared and nothing is asked twice.
  const providers = useQuery({ ...orpc.einvoice.providers.queryOptions(), enabled: !isGlobalPack });
  const connections = useQuery({ ...orpc.einvoice.connections.list.queryOptions(), enabled: !isGlobalPack });
  const einvoice = !isGlobalPack && einvoiceCardShown(providers.data, connections.data);
  const marketplaceProviders = useQuery(orpc.marketplace.providers.queryOptions());
  const marketplaceConnections = useQuery(orpc.marketplace.connections.list.queryOptions());
  const marketplace = marketplaceCardShown(marketplaceProviders.data?.adapters, marketplaceConnections.data);
  const posList = useQuery({ ...orpc.marketplace.pos.list.queryOptions(), enabled: !isGlobalPack });
  const posOffered = !isGlobalPack && posList.data !== undefined;
  const posActions = usePosConnectionActions(posOffered ? posList.data : undefined);
  const misaAmisStatus = useQuery({ ...orpc.misaAmis.status.queryOptions(), enabled: !isGlobalPack });
  const misaAmisConnections = useQuery({ ...orpc.misaAmis.connections.list.queryOptions(), enabled: !isGlobalPack });
  const misaAmis =
    !isGlobalPack &&
    misaAmisCardShown(misaAmisStatus.data?.offered === true || misaAmisStatus.data?.aspOffered === true, misaAmisConnections.data);
  const shown = bank || einvoice || marketplace || posOffered || misaAmis;
  // A link to #integrations (the sales invoices screen sends owners here to connect a provider, #3602) scrolls here once the section is drawn.
  useEffect(() => {
    if (shown && window.location.hash === '#integrations') document.getElementById('integrations')?.scrollIntoView({ block: 'start' });
  }, [shown]);
  if (!shown) return null;
  return (
    <section id="integrations" aria-labelledby={headingId} className="scroll-mt-4">
      <h2 id={headingId} className="text-base font-semibold text-foreground">
        {t('title')}
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">{t('lead')}</p>
      <div className="mt-4 grid gap-6">
        {bank && (
          <BankFeedsCard
            key={`bank-feeds:${orgSlug}`}
            role={role}
            layout={cardLayout}
            isGlobal={isGlobalPack}
            orgSlug={orgSlug}
            offers={{
              sandbox: sandboxOffered,
              tingee: !isGlobalPack && tingeeOffered,
              sepay: !isGlobalPack && sepayOffered,
              wise: wiseOffered,
              stripe: stripeOffered,
              plaid: plaidOffered,
              gocardless: gocardlessOffered,
            }}
          />
        )}
        {bank && !isGlobalPack && (
          <TingeeCollectionCard key={`tingee-collection:${orgSlug}`} role={role} tingeeOffered={tingeeOffered} />
        )}
        {einvoice && <EInvoiceConnectionsCard key={`einvoice-connections:${orgSlug}`} role={role} layout={cardLayout} />}
        {marketplace && <MarketplaceConnectionsCard key={`marketplace-connections:${orgSlug}`} role={role} orgSlug={orgSlug} layout={cardLayout} />}
        {posOffered && (
          <PosConnectionsSection
            key={`pos-connections:${orgSlug}`}
            role={role}
            orgSlug={orgSlug}
            connections={posList.data}
            previews={posActions.previews}
            previewConnectionIds={posActions.previewConnectionIds}
            previewFetchingByPlatform={posActions.previewFetchingByPlatform}
            previewErrorByPlatform={posActions.previewErrorByPlatform}
            onTest={posActions.onTest}
            onSyncPreview={posActions.onSyncPreview}
            pendingNotice={posActions.pendingNotice}
            actionError={posActions.actionError}
          />
        )}
        {misaAmis && <MisaAmisConnectionsCard key={`misa-amis-connections:${orgSlug}`} role={role} layout={cardLayout} />}
      </div>
    </section>
  );
}
