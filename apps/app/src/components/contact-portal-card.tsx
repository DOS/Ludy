// SPDX-License-Identifier: AGPL-3.0-only
// Contact Detail card for Unified Customer Self-Service Hub link management (/-/customer#<token>, #12389, Wave F3).
// - 1-click Create & Copy / Copy / Rotate / Revoke for owner|admin|member; viewer is strictly read-only.
// - Raw tokens are held in-memory only for the current browser tab via customer-portal-session.ts (never persisted).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  absoluteCustomerPortalUrl,
  forgetCustomerPortalLink,
  forgetCustomerPortalLinksForParty,
  getCustomerPortalLink,
  rememberCustomerPortalLink,
} from '../lib/customer-portal-session.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { ErrorText } from './ui.tsx';

export function ContactPortalCard({
  slug,
  partyId,
  canEdit,
}: {
  slug: string;
  partyId: string;
  canEdit: boolean;
}) {
  const t = useTranslations('contacts.customerPortal');
  const f = useFormat();
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const listQuery = useQuery({
    ...orpc.crm.customerPortal.listLinks.queryOptions({ input: { partyId } }),
  });

  const data = listQuery.data;
  const activeLink = data?.links.find((l) => l.active) ?? null;
  const cachedLink = activeLink
    ? (getCustomerPortalLink(slug, data?.canonicalPartyId ?? partyId, activeLink.id) ??
      getCustomerPortalLink(slug, partyId, activeLink.id))
    : null;

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.customerPortal.key() });
  };

  const createOrCopyMutation = useMutation({
    mutationFn: async (rotate: boolean) => {
      if (!rotate && cachedLink) {
        const copied = await copyTextToClipboard(absoluteCustomerPortalUrl(cachedLink.path));
        return { copied, rotated: false, createdNew: false, evictedCount: 0 };
      }
      const created = await client.crm.customerPortal.createLink({
        partyId,
        ...(rotate ? { rotate: true } : {}),
      });
      rememberCustomerPortalLink(slug, [partyId, created.canonicalPartyId], {
        linkId: created.linkId,
        path: created.path,
      });
      const copied = await copyTextToClipboard(absoluteCustomerPortalUrl(created.path));
      refresh();
      return { copied, rotated: rotate, createdNew: true, evictedCount: created.evictedCount };
    },
    onSuccess: ({ copied, rotated, createdNew, evictedCount }) => {
      if (rotated) {
        setStatusNote(copied ? t('rotatedAndCopied') : t('rotatedCopyFailed'));
      } else if (createdNew) {
        if (evictedCount > 0) {
          setStatusNote(
            copied
              ? t('createdAndCopiedEvicted', { count: f.number(evictedCount) })
              : t('createdCopyFailedEvicted', { count: f.number(evictedCount) }),
          );
        } else {
          setStatusNote(copied ? t('createdAndCopied') : t('createdCopyFailed'));
        }
      } else {
        setStatusNote(copied ? t('copied') : t('copyFailed'));
      }
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (linkId: string) => client.crm.customerPortal.revokeLink({ linkId, revokeAll: true }),
    onSuccess: (_res, linkId) => {
      forgetCustomerPortalLink(linkId);
      forgetCustomerPortalLinksForParty(slug, [partyId, data?.canonicalPartyId]);
      setStatusNote(t('revoked'));
      refresh();
    },
  });

  return (
    <Card className="space-y-3 p-4" data-testid="contact-customer-portal-card">
      <div className="flex items-start justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
          <p className="text-xs text-muted-foreground">{t('hint')}</p>
        </div>
        <Badge variant={activeLink ? 'success' : 'outline'}>
          {activeLink ? t('statusActive') : t('statusNone')}
        </Badge>
      </div>

      {listQuery.isError && <ErrorText>{errorMessage(listQuery.error)}</ErrorText>}

      {activeLink && (
        <dl className="space-y-1 text-xs text-muted-foreground">
          {(data?.activeCount ?? 0) > 1 && (
            <div className="flex items-center justify-between gap-2">
              <dt>{t('activeLinksLabel')}</dt>
              <dd className="font-medium tabular-nums text-foreground">{f.number(data?.activeCount ?? 1)}</dd>
            </div>
          )}
          <div className="flex items-center justify-between gap-2">
            <dt>{t('viewsLabel')}</dt>
            <dd className="font-medium tabular-nums text-foreground">{f.number(activeLink.views)}</dd>
          </div>
          {activeLink.lastViewedAt && (
            <div className="flex items-center justify-between gap-2">
              <dt>{t('lastViewedLabel')}</dt>
              <dd className="tabular-nums text-foreground">{f.dateTime(activeLink.lastViewedAt)}</dd>
            </div>
          )}
          <div className="flex items-center justify-between gap-2">
            <dt>{t('expiresLabel')}</dt>
            <dd className="tabular-nums text-foreground">
              {activeLink.expiresAt ? f.date(activeLink.expiresAt) : t('noExpiry')}
            </dd>
          </div>
        </dl>
      )}

      {canEdit && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant={activeLink ? 'outline' : 'default'}
            className={PHONE_TARGET}
            loading={createOrCopyMutation.isPending}
            disabled={revokeMutation.isPending}
            data-testid="contact-portal-create-copy"
            onClick={() => createOrCopyMutation.mutate(false)}
          >
            {cachedLink ? t('copyAction') : activeLink ? t('issueCopyAction') : t('createCopyAction')}
          </Button>
          {activeLink && (
            <>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                loading={createOrCopyMutation.isPending}
                disabled={revokeMutation.isPending}
                data-testid="contact-portal-rotate"
                onClick={() => createOrCopyMutation.mutate(true)}
              >
                {t('rotateAction')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                loading={revokeMutation.isPending}
                disabled={createOrCopyMutation.isPending}
                data-testid="contact-portal-revoke"
                onClick={() => revokeMutation.mutate(activeLink.id)}
              >
                {t('revokeAction')}
              </Button>
            </>
          )}
        </div>
      )}

      {statusNote && (
        <p role="status" aria-live="polite" className="text-xs font-medium text-foreground">
          {statusNote}
        </p>
      )}
      {(createOrCopyMutation.error || revokeMutation.error) && (
        <ErrorText>{errorMessage(createOrCopyMutation.error ?? revokeMutation.error)}</ErrorText>
      )}
    </Card>
  );
}
