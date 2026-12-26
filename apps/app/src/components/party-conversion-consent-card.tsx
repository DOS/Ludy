// SPDX-License-Identifier: AGPL-3.0-only
// Contact-level VN PDPL ad conversion consent control (#13108):
// kept in its own component file using the `contacts` i18n namespace so CRM contact detail
// routes never pull the `ads` locale chunk into their bundle.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

export function PartyConversionConsentCard({
  partyId,
  canEdit,
}: {
  partyId: string;
  canEdit: boolean;
}) {
  const t = useTranslations('contacts.conversionConsent');
  const fmt = useFormat();

  const consentQuery = useQuery({
    ...orpc.ads.conversionsPartyConsentGet.queryOptions({ input: { partyId } }),
    retry: false,
    staleTime: 30_000,
  });

  const setConsentMutation = useMutation({
    mutationFn: (consentStatus: 'granted' | 'revoked') =>
      client.ads.conversionsPartyConsentSet({
        partyId,
        consentStatus,
        consentSource: 'crm_manual',
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({
        queryKey: orpc.ads.conversionsPartyConsentGet.queryOptions({ input: { partyId } }).queryKey,
      });
      void queryClient.invalidateQueries({ queryKey: orpc.ads.conversionsHealth.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.ads.conversionsEvents.key() });
      toast(
        updated.consentStatus === 'granted' ? t('grantedToast') : t('revokedToast'),
        'success',
      );
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  if (consentQuery.isPending || consentQuery.error || !consentQuery.data) {
    return null;
  }

  const consent = consentQuery.data;
  const isGranted = consent.consentStatus === 'granted';
  const isRevoked = consent.consentStatus === 'revoked';

  return (
    <Card className="p-4 space-y-3" data-testid="party-conversion-consent-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
        <Badge variant={isGranted ? 'success' : isRevoked ? 'warning' : 'secondary'}>
          {isGranted ? t('status.granted') : isRevoked ? t('status.revoked') : t('status.unset')}
        </Badge>
      </div>
      <p className="text-xs text-muted-foreground">{t('description')}</p>
      {consent.updatedAt && (
        <p className="text-xs text-muted-foreground">
          {t('updatedAt', { when: fmt.dateTime(consent.updatedAt) })}
        </p>
      )}
      {canEdit && (
        <div className="flex flex-wrap gap-2">
          {!isGranted && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={TOUCH_BUTTON}
              data-testid="ads-conversion-consent-grant"
              loading={setConsentMutation.isPending}
              onClick={() => setConsentMutation.mutate('granted')}
            >
              {t('grantAction')}
            </Button>
          )}
          {isGranted && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={TOUCH_BUTTON}
              data-testid="ads-conversion-consent-revoke"
              loading={setConsentMutation.isPending}
              onClick={() => setConsentMutation.mutate('revoked')}
            >
              {t('revokeAction')}
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}
