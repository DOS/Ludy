// SPDX-License-Identifier: AGPL-3.0-only
// Reusable CRM data hygiene & risk shield badges and inline alert banners (#9083, Slices E1 & E2):
// - Surfaces bounced/suppressed email warnings, MX health warnings, and enterprise MST status/drift alerts.
// - Uses @ludy/ui primitives + semantic color tokens only, 44px mobile touch targets, zero nested <form>,
//   and full AI-off parity (FollowupDraftAction appears only when canEdit && aiEnabled).
import { useTranslations } from 'use-intl';
import {
  isMstRiskStatus,
  type CrmHygieneBatchItem,
  type CrmPartyHygieneOutput,
  type EmailRiskWarning,
  type MstRiskWarning,
  type MxHealthStatus,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { FollowupDraftAction } from './followup-draft.tsx';
import { getConfig } from '../lib/auth.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export function isCrmAiEnabled(): boolean {
  try {
    return getConfig().aiEnabled === true;
  } catch {
    return false;
  }
}

export function readPartyHygieneResult(data: unknown): CrmPartyHygieneOutput | undefined {
  if (!data || typeof data !== 'object' || !('mxStatus' in data)) return undefined;
  return data as CrmPartyHygieneOutput;
}

export function indexHygieneBatch(data: unknown): Map<string, CrmHygieneBatchItem> {
  const map = new Map<string, CrmHygieneBatchItem>();
  if (!data || typeof data !== 'object') return map;
  const items = (data as { items?: unknown }).items;
  if (!Array.isArray(items)) return map;
  for (const item of items) {
    if (item && typeof item === 'object' && 'partyId' in item && typeof item.partyId === 'string') {
      map.set(item.partyId, item as CrmHygieneBatchItem);
    }
  }
  return map;
}

export function ContactHygieneBadges({
  emailRisk,
  mstRisk,
  mxStatus,
  className,
}: {
  emailRisk: EmailRiskWarning | null;
  mstRisk: MstRiskWarning | null;
  mxStatus?: MxHealthStatus;
  className?: string;
}) {
  const t = useTranslations('contacts.enrichment.shield');
  const hasSuppressed = Boolean(emailRisk?.suppressed);
  const hasMxProblem = !hasSuppressed && (mxStatus === 'no_mx' || mxStatus === 'invalid_domain');
  const hasMstStatusRisk = Boolean(mstRisk && isMstRiskStatus(mstRisk.mstStatus));
  const hasMstDrift = Boolean(mstRisk?.addressDrifted);

  if (!hasSuppressed && !hasMxProblem && !hasMstStatusRisk && !hasMstDrift) {
    return null;
  }

  return (
    <span className={`inline-flex flex-wrap items-center gap-1 ${className ?? ''}`} data-testid="contact-hygiene-badges">
      {hasSuppressed && (
        <Badge variant="destructive" data-testid="hygiene-badge-bounced">
          {t('badgeBounced')}
        </Badge>
      )}
      {hasMxProblem && (
        <Badge variant="warning" data-testid="hygiene-badge-mx">
          {t('badgeMxRisk')}
        </Badge>
      )}
      {hasMstStatusRisk && mstRisk && (
        <Badge variant="destructive" data-testid="hygiene-badge-mst-risk">
          {t(`mstStatus.${mstRisk.mstStatus}`)}
        </Badge>
      )}
      {hasMstDrift && (
        <Badge variant="warning" data-testid="hygiene-badge-mst-drift">
          {t('badgeMstDrift')}
        </Badge>
      )}
    </span>
  );
}

export function HygieneRiskBanner({
  emailRisk,
  mstRisk,
  mxStatus,
  checkedEmail,
  partyId,
  dealId,
  canEdit,
  aiEnabled,
  onEditContact,
  compact = false,
}: {
  emailRisk: EmailRiskWarning | null;
  mstRisk: MstRiskWarning | null;
  mxStatus: MxHealthStatus;
  checkedEmail: string | null;
  partyId: string;
  dealId?: string | null;
  canEdit: boolean;
  aiEnabled: boolean;
  onEditContact?: () => void;
  compact?: boolean;
}) {
  const t = useTranslations('contacts.enrichment.shield');
  const hasSuppressed = Boolean(emailRisk?.suppressed);
  const hasMxRisk = !hasSuppressed && (mxStatus === 'no_mx' || mxStatus === 'invalid_domain');
  const hasEmailIssue = hasSuppressed || hasMxRisk;
  const hasMstRisk = Boolean(mstRisk && isMstRiskStatus(mstRisk.mstStatus));
  const hasMstDrift = Boolean(mstRisk?.addressDrifted);
  const hasMstIssue = hasMstRisk || hasMstDrift;

  if (!hasEmailIssue && !hasMstIssue) {
    return null;
  }

  const severe = hasSuppressed || hasMstRisk;
  const displayEmail = checkedEmail ?? emailRisk?.email ?? '';
  const partyLabel = emailRisk?.partyName ?? mstRisk?.partyName ?? displayEmail;

  return (
    <Alert
      variant={severe ? 'destructive' : 'default'}
      role={severe ? 'alert' : 'status'}
      className={
        severe
          ? 'border-destructive/40 bg-destructive/10 p-3 text-sm text-foreground'
          : 'border-warning/40 bg-warning/10 p-3 text-sm text-foreground'
      }
      data-testid="hygiene-risk-banner"
    >
      <ProjectIcon name="alertTriangle" className={severe ? 'text-destructive' : 'text-warning'} />
      <AlertDescription className="col-start-2 space-y-2.5 [&_p]:mb-0">
        {hasEmailIssue && (
          <div className="space-y-1.5" data-testid="hygiene-banner-email">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">
                {t('bannerEmailTitle', { email: displayEmail })}
              </span>
              {hasSuppressed && emailRisk ? (
                <Badge variant="destructive">
                  {t(`bouncedReason.${emailRisk.suppressionReason ?? 'unknown'}`)}
                </Badge>
              ) : (
                <Badge variant="warning">{t('badgeMxRisk')}</Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {hasSuppressed
                ? t('bouncedHint')
                : mxStatus === 'invalid_domain'
                  ? t('mxInvalidDomainHint')
                  : t('mxNoMxHint')}
            </p>
            {!compact && canEdit && aiEnabled && hasSuppressed && (
              <FollowupDraftAction
                input={{
                  reason: 'customer_bounced',
                  partyId,
                  ...(dealId ? { dealId } : {}),
                }}
                label={partyLabel}
                buttonLabel={t('askMessage')}
                buttonAriaLabel={t('askMessageOf', { name: partyLabel })}
              />
            )}
          </div>
        )}

        {hasMstIssue && mstRisk && (
          <div className="space-y-1.5" data-testid="hygiene-banner-mst">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">
                {t('bannerMstTitle', { taxCode: mstRisk.taxCode })}
              </span>
              <Badge variant={hasMstRisk ? 'destructive' : 'warning'}>
                {t(`mstStatus.${mstRisk.mstStatus}`)}
              </Badge>
              {hasMstDrift && <Badge variant="warning">{t('addressDriftBadge')}</Badge>}
            </div>
            {hasMstDrift && (
              <div className="space-y-0.5 text-xs text-muted-foreground">
                {mstRisk.storedAddress && (
                  <p>{t('storedAddress', { value: mstRisk.storedAddress })}</p>
                )}
                {mstRisk.registeredAddress && (
                  <p className="font-medium text-foreground">
                    {t('registeredAddress', { value: mstRisk.registeredAddress })}
                  </p>
                )}
              </div>
            )}
            <p className="text-xs text-muted-foreground">{t('mstQuoteNotice')}</p>
            {!compact && canEdit && aiEnabled && (
              <FollowupDraftAction
                input={{
                  reason: 'mst_status_changed',
                  partyId,
                  ...(dealId ? { dealId } : {}),
                }}
                label={mstRisk.partyName}
                buttonLabel={t('askMessage')}
                buttonAriaLabel={t('askMessageOf', { name: mstRisk.partyName })}
              />
            )}
          </div>
        )}

        {canEdit && onEditContact && (
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={onEditContact}
              data-testid="hygiene-edit-contact"
            >
              {t('editContact')}
            </Button>
          </div>
        )}
      </AlertDescription>
    </Alert>
  );
}
