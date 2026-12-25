// SPDX-License-Identifier: AGPL-3.0-only
// Independent Org CA and Member (Personal) CA status & challenge code display (#12562).
import { useTranslations } from 'use-intl';
import type { SignCaSigningRequestRecord } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import type { SignCaConnectionRecord } from '../../lib/sign-api.ts';

export interface DualCaRequestSelection {
  latestOrgCaRequest: SignCaSigningRequestRecord | null;
  latestMemberCaRequest: SignCaSigningRequestRecord | null;
}

/**
 * Selects the newest Org CA request (`caConnectionId != null` or `caScope === 'org'`)
 * and newest Member/Personal CA request (`memberCaConnectionId != null` or `caScope === 'member'`)
 * independently, so a newer personal CA request never hides an active org CA challenge code
 * (or vice versa), including when another member's `memberCaConnectionId` is redacted to `null`.
 * When `activeMemberCaConnectionId` is provided, prefers the viewer's own member CA request
 * so another member's newer request never hides the viewer's pending challenge code.
 */
export function selectLatestDualCaRequests(
  items: readonly SignCaSigningRequestRecord[],
  options?: { activeMemberCaConnectionId?: string | null | undefined },
): DualCaRequestSelection {
  const latestOrgCaRequest =
    items.find((r) => r.caConnectionId != null || r.caScope === 'org') ?? null;
  const activeMemberConnId = options?.activeMemberCaConnectionId ?? null;
  const latestMemberCaRequest =
    (activeMemberConnId
      ? items.find((r) => r.memberCaConnectionId === activeMemberConnId)
      : undefined) ??
    items.find((r) => r.memberCaConnectionId != null || r.caScope === 'member') ??
    null;
  return { latestOrgCaRequest, latestMemberCaRequest };
}

function caRequestBadgeVariant(
  req: SignCaSigningRequestRecord,
): 'success' | 'brand' | 'destructive' {
  if (req.status === 'signed' && req.padesFileId) return 'success';
  if (req.status === 'pending' || (req.status === 'signed' && !req.padesFileId)) return 'brand';
  return 'destructive';
}

function caRequestDisplayStatus(
  req: SignCaSigningRequestRecord,
): SignCaSigningRequestRecord['status'] {
  return req.status === 'signed' && !req.padesFileId ? 'pending' : req.status;
}

export interface DualCaChallengePanelProps {
  latestOrgCaRequest: SignCaSigningRequestRecord | null;
  latestMemberCaRequest: SignCaSigningRequestRecord | null;
  activeCaConnection: SignCaConnectionRecord | null;
  activeMemberCaConnection: SignCaConnectionRecord | null;
}

export function DualCaChallengePanel({
  latestOrgCaRequest,
  latestMemberCaRequest,
  activeCaConnection,
  activeMemberCaConnection,
}: DualCaChallengePanelProps) {
  const t = useTranslations('sign');

  const hasAnyRequest = latestOrgCaRequest !== null || latestMemberCaRequest !== null;

  return (
    <div className="space-y-2" data-testid="sign-dual-ca-challenge-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">{t('ca.envelopeSectionTitle')}</span>
        {!hasAnyRequest && activeMemberCaConnection ? (
          <span className="text-xs text-muted-foreground">
            {t('ca.personalActiveProvider', {
              provider: t(`ca.providers.${activeMemberCaConnection.provider}`),
            })}
          </span>
        ) : !hasAnyRequest && activeCaConnection ? (
          <span className="text-xs text-muted-foreground">
            {t('ca.envelopeActiveProvider', {
              provider: t(`ca.providers.${activeCaConnection.provider}`),
            })}
          </span>
        ) : null}
      </div>

      {latestOrgCaRequest ? (
        <div
          className="space-y-1 rounded border border-border bg-muted/30 px-2.5 py-2"
          data-testid="sign-org-ca-request-status-row"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {t('ca.orgActiveProvider', {
                provider: t(`ca.providers.${latestOrgCaRequest.provider}`),
              })}
            </span>
            <Badge
              variant={caRequestBadgeVariant(latestOrgCaRequest)}
              data-testid="sign-org-ca-request-status"
            >
              {t(`ca.requestStatus.${caRequestDisplayStatus(latestOrgCaRequest)}`)}
            </Badge>
          </div>
          {latestOrgCaRequest.challengeCode && latestOrgCaRequest.status === 'pending' ? (
            <p className="font-mono text-xs text-foreground [overflow-wrap:anywhere]" data-testid="sign-org-ca-challenge-code">
              {t('ca.challengeCodeLabel', { challenge: latestOrgCaRequest.challengeCode })}
            </p>
          ) : null}
        </div>
      ) : null}

      {latestMemberCaRequest ? (
        <div
          className="space-y-1 rounded border border-border bg-muted/30 px-2.5 py-2"
          data-testid="sign-member-ca-request-status-row"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {t('ca.personalActiveProvider', {
                provider: t(`ca.providers.${latestMemberCaRequest.provider}`),
              })}
            </span>
            <Badge
              variant={caRequestBadgeVariant(latestMemberCaRequest)}
              data-testid="sign-member-ca-request-status"
            >
              {t(`ca.requestStatus.${caRequestDisplayStatus(latestMemberCaRequest)}`)}
            </Badge>
          </div>
          {latestMemberCaRequest.challengeCode && latestMemberCaRequest.status === 'pending' ? (
            <p className="font-mono text-xs text-foreground [overflow-wrap:anywhere]" data-testid="sign-member-ca-challenge-code">
              {t('ca.challengeCodeLabel', { challenge: latestMemberCaRequest.challengeCode })}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
