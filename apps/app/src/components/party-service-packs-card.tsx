// SPDX-License-Identifier: AGPL-3.0-only
// Contact / Company detail card showing prepaid service packs and session credit balances (#12506, Wave G2).
// Provides 1-click grant, 1-click check-in (-1 credit), 1-click undo, append-only ledger view, and renewal reminder.
// Works 100% with AI off; zero coworker chat buttons or drawers.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { CustomerServicePackView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  GrantServicePackDialog,
  ServicePackLedgerDialog,
  ServicePackRenewalDialog,
  invalidateServicePacks,
} from './service-pack-dialogs.tsx';
import { ErrorText } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { formatDate } from '../lib/format.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function statusBadgeVariant(status: CustomerServicePackView['effectiveStatus']): 'success' | 'warning' | 'destructive' | 'outline' {
  if (status === 'active') return 'success';
  if (status === 'cancelled') return 'destructive';
  return 'warning';
}

export function PartyServicePacksCard({
  partyId,
  partyName,
  canEdit,
  canManage = false,
  baseCurrency = 'VND',
}: {
  partyId: string;
  partyName?: string | null | undefined;
  canEdit: boolean;
  canManage?: boolean | undefined;
  baseCurrency?: string | undefined;
}) {
  const t = useTranslations('servicePacks');
  const { locale } = useLocaleSetting();

  const [grantOpen, setGrantOpen] = useState(false);
  const [ledgerPackId, setLedgerPackId] = useState<string | null>(null);
  const [renewalPack, setRenewalPack] = useState<CustomerServicePackView | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const packsQuery = useQuery({
    ...orpc.crm.servicePacks.list.queryOptions({ input: { partyId, filter: 'all' } }),
    staleTime: 30_000,
  });

  const redeemMutation = useMutation({
    mutationFn: (packId: string) =>
      client.crm.servicePacks.redeem({ packId, count: 1, reasonCode: 'staff_checkin' }),
    onSuccess: () => {
      setActionError(null);
      invalidateServicePacks(partyId);
      toast(t('toast.redeemed'), 'success');
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const undoMutation = useMutation({
    mutationFn: ({ packId, ledgerEntryId }: { packId: string; ledgerEntryId: string }) =>
      client.crm.servicePacks.undo({ packId, ledgerEntryId }),
    onSuccess: () => {
      setActionError(null);
      invalidateServicePacks(partyId);
      toast(t('toast.undone'), 'success');
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const packs = packsQuery.data?.packs ?? [];

  return (
    <>
      <Card className="space-y-3 p-4" data-testid="party-service-packs-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-foreground">{t('cardTitle')}</h2>
            <p className="text-xs text-muted-foreground">{t('cardSubtitle')}</p>
          </div>
          {canEdit && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => setGrantOpen(true)}
              data-testid="party-grant-service-pack-btn"
            >
              {t('actions.grant')}
            </Button>
          )}
        </div>

        {actionError && <ErrorText>{actionError}</ErrorText>}

        {packsQuery.isLoading ? (
          <p className="text-xs text-muted-foreground">{t('loading')}</p>
        ) : packsQuery.error ? (
          <ErrorText>{errorMessage(packsQuery.error)}</ErrorText>
        ) : packs.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="party-service-packs-empty">
            {t('emptyForParty')}
          </p>
        ) : (
          <ul className="space-y-2.5">
            {packs.map((pack) => {
              const pct = pack.totalSessions > 0 ? Math.min(100, Math.round((pack.remainingSessions / pack.totalSessions) * 100)) : 0;
              return (
                <li
                  key={pack.id}
                  className="space-y-2 rounded-lg border border-border bg-muted/15 p-3"
                  data-testid="party-service-pack-item"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <p className="text-sm font-medium text-foreground">{pack.name}</p>
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {t('remainingOfTotal', {
                          remaining: String(pack.remainingSessions),
                          total: String(pack.totalSessions),
                        })}
                        {' · '}
                        {pack.expiresAt
                          ? t('expiresOn', { date: formatDate(pack.expiresAt, locale) })
                          : t('noExpiry')}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge variant={statusBadgeVariant(pack.effectiveStatus)}>
                        {t(`status.${pack.effectiveStatus}`)}
                      </Badge>
                      {pack.attentionReason && (
                        <Badge variant="warning" data-testid="party-service-pack-attention">
                          {t(`attention.${pack.attentionReason}`)}
                        </Badge>
                      )}
                    </div>
                  </div>

                  <div
                    className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                    role="progressbar"
                    aria-valuenow={pack.remainingSessions}
                    aria-valuemin={0}
                    aria-valuemax={pack.totalSessions}
                    aria-label={t('progressAria', {
                      name: pack.name,
                      remaining: String(pack.remainingSessions),
                      total: String(pack.totalSessions),
                    })}
                  >
                    <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {canEdit && pack.effectiveStatus === 'active' && pack.remainingSessions > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={redeemMutation.isPending}
                        disabled={redeemMutation.isPending}
                        onClick={() => redeemMutation.mutate(pack.id)}
                        data-testid="party-service-pack-checkin"
                      >
                        {t('actions.checkIn')}
                      </Button>
                    )}
                    {canEdit && pack.latestReversibleRedeemId && pack.effectiveStatus !== 'cancelled' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        loading={undoMutation.isPending}
                        disabled={undoMutation.isPending}
                        onClick={() =>
                          undoMutation.mutate({
                            packId: pack.id,
                            ledgerEntryId: pack.latestReversibleRedeemId as string,
                          })
                        }
                        data-testid="party-service-pack-undo"
                      >
                        {t('actions.undo')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      onClick={() => setLedgerPackId(pack.id)}
                      data-testid="party-service-pack-ledger"
                    >
                      {t('actions.history')}
                    </Button>
                    {canEdit && pack.effectiveStatus !== 'cancelled' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        onClick={() => setRenewalPack(pack)}
                        data-testid="party-service-pack-renew"
                      >
                        {t('actions.sendRenewal')}
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <GrantServicePackDialog
        open={grantOpen}
        onOpenChange={setGrantOpen}
        partyId={partyId}
        partyName={partyName}
        baseCurrency={baseCurrency}
      />

      <ServicePackLedgerDialog
        packId={ledgerPackId}
        canEdit={canEdit}
        canManage={canManage}
        onClose={() => setLedgerPackId(null)}
      />

      <ServicePackRenewalDialog
        pack={renewalPack}
        onClose={() => setRenewalPack(null)}
      />
    </>
  );
}
