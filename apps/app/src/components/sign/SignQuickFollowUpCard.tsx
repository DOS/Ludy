// SPDX-License-Identifier: AGPL-3.0-only
// Compact "Quick Follow-Up" card on multi-signer in-flight Envelope Detail screens (#12009, Wave 39D Slice 115).
// Provides 1-click zero-token-leak Zalo group progress copy and explicit 1-to-1 per-signer private follow-up copy.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import {
  buildIndividualSignerNudge,
  buildSafeGroupProgressMessage,
  isConfidentialFollowUpSourceKind,
  isCurrentTurnSequentialSigner,
  isMultiSignerFollowUpEligible,
  isPendingFollowUpStatus,
  type FollowUpLocale,
  type FollowUpRoutingMode,
} from '../../lib/sign-follow-up-copy.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { toast } from '../../lib/toast.ts';

export interface SignQuickFollowUpSigner {
  readonly id: string;
  readonly name: string;
  readonly roleLabel?: string | null | undefined;
  readonly signerRole: 'signer' | 'approver' | 'cc';
  readonly routingOrder: number;
  readonly status: 'waiting' | 'pending' | 'viewed' | 'signed' | 'declined' | 'voided' | 'expired';
  readonly requireEmailOtp?: boolean | undefined;
  readonly userId?: string | null | undefined;
}

export interface SignQuickFollowUpCardProps {
  readonly orgSlug: string;
  readonly envelopeId: string;
  readonly envelopeTitle: string;
  readonly status: string;
  readonly routingMode: FollowUpRoutingMode;
  readonly sourceKind: string;
  readonly expiresAt?: string | null | undefined;
  readonly signers: readonly SignQuickFollowUpSigner[];
  readonly canManageLinks: boolean;
  readonly currentUserId?: string | null | undefined;
  readonly isEnvelopeExpired?: boolean | undefined;
  readonly onMintSignerLink?: ((signerId: string) => Promise<string | null>) | undefined;
}

export function SignQuickFollowUpCard({
  orgSlug,
  envelopeId,
  envelopeTitle,
  status,
  routingMode,
  sourceKind,
  expiresAt,
  signers,
  canManageLinks,
  currentUserId = null,
  isEnvelopeExpired = false,
  onMintSignerLink,
}: SignQuickFollowUpCardProps) {
  const t = useTranslations('sign.quickFollowUp');
  const rawLocale = useLocale();
  const locale: FollowUpLocale = rawLocale === 'en' ? 'en' : 'vi';
  const f = useFormat();

  const [groupCopied, setGroupCopied] = useState(false);
  const [copiedSignerId, setCopiedSignerId] = useState<string | null>(null);
  const [busySignerId, setBusySignerId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const scopeKeyRef = useRef(`${orgSlug}\0${envelopeId}`);
  const busySignerRef = useRef<string | null>(null);

  useEffect(() => {
    scopeKeyRef.current = `${orgSlug}\0${envelopeId}`;
    busySignerRef.current = null;
    setGroupCopied(false);
    setCopiedSignerId(null);
    setBusySignerId(null);
    setAnnouncement('');
  }, [orgSlug, envelopeId]);

  const eligible = useMemo(
    () => canManageLinks && !isEnvelopeExpired && isMultiSignerFollowUpEligible({ status, signers }),
    [canManageLinks, isEnvelopeExpired, status, signers],
  );

  const dueDateText = useMemo(
    () => (expiresAt ? f.dateTime(expiresAt) : null),
    [expiresAt, f],
  );

  const isConfidential = isConfidentialFollowUpSourceKind(sourceKind);

  const groupProgress = useMemo(
    () =>
      buildSafeGroupProgressMessage({
        envelopeTitle,
        signers,
        routingMode,
        sourceKind,
        dueDateText,
        locale,
      }),
    [envelopeTitle, signers, routingMode, sourceKind, dueDateText, locale],
  );

  const pendingSigners = useMemo(() => {
    const actionable = signers
      .map((signer, index) => ({ signer, index }))
      .filter((entry) => entry.signer.signerRole !== 'cc' && isPendingFollowUpStatus(entry.signer.status));

    if (routingMode === 'sequential') {
      actionable.sort((a, b) => {
        if (a.signer.routingOrder !== b.signer.routingOrder) {
          return a.signer.routingOrder - b.signer.routingOrder;
        }
        return a.index - b.index;
      });
    }

    return actionable.map((entry) => ({
      signer: entry.signer,
      isCurrentTurn: routingMode === 'sequential' && isCurrentTurnSequentialSigner(entry.signer.status),
      isWaitingInQueue: routingMode === 'sequential' && entry.signer.status === 'waiting',
    }));
  }, [signers, routingMode]);

  if (!eligible) {
    return null;
  }

  const handleCopyGroupProgress = async () => {
    if (!groupProgress.allowed || !groupProgress.text) return;
    const actionScope = scopeKeyRef.current;
    const copied = await copyTextToClipboard(groupProgress.text);
    if (scopeKeyRef.current !== actionScope) return;
    if (copied) {
      setGroupCopied(true);
      setAnnouncement(t('announceGroupCopied'));
      toast(t('toastGroupCopied'));
    } else {
      setAnnouncement(t('copyFailed'));
      toast(t('copyFailed'), 'error');
    }
  };

  const handleCopyIndividualNudge = async (signer: SignQuickFollowUpSigner, isCurrentTurn: boolean) => {
    if (busySignerRef.current !== null || signer.status === 'waiting') return;
    const actionScope = scopeKeyRef.current;
    busySignerRef.current = signer.id;
    setBusySignerId(signer.id);
    try {
      let signingUrl: string | null = null;
      const canMintForSigner =
        Boolean(onMintSignerLink) &&
        !isEnvelopeExpired &&
        (signer.status === 'pending' || signer.status === 'viewed') &&
        !(signer.userId && signer.userId !== currentUserId);

      if (canMintForSigner && onMintSignerLink) {
        signingUrl = await onMintSignerLink(signer.id);
      }

      if (scopeKeyRef.current !== actionScope) return;

      const nudge = buildIndividualSignerNudge({
        envelopeTitle,
        signerName: signer.name,
        roleLabel: signer.roleLabel,
        signingUrl,
        dueDateText,
        requireEmailOtp: signer.requireEmailOtp,
        isCurrentTurn,
        signerStatus: signer.status,
        locale,
      });

      const copied = await copyTextToClipboard(nudge.text);
      if (scopeKeyRef.current !== actionScope) return;
      if (copied) {
        setCopiedSignerId(signer.id);
        const msg = t('announceSignerCopied', { name: signer.name });
        setAnnouncement(msg);
        toast(msg);
      } else {
        const failMsg = signingUrl ? t('copyFailedMintedLink') : t('copyFailed');
        setAnnouncement(failMsg);
        toast(failMsg, 'error');
      }
    } catch (err) {
      if (scopeKeyRef.current === actionScope) {
        const msg = err instanceof Error && err.message ? err.message : t('copyFailed');
        toast(msg, 'error');
      }
    } finally {
      if (scopeKeyRef.current === actionScope) {
        busySignerRef.current = null;
        setBusySignerId(null);
      }
    }
  };

  return (
    <Card className="border-border/80 bg-card shadow-sm" data-testid="sign-quick-followup-card">
      <div role="status" aria-live="polite" className="sr-only" data-testid="sign-quick-followup-live">
        {announcement}
      </div>

      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm font-semibold sm:text-base">{t('title')}</CardTitle>
          <Badge variant="outline" className="text-xs">
            {t('progressBadge', {
              signed: String(groupProgress.signedCount),
              total: String(groupProgress.totalCount),
            })}
          </Badge>
        </div>
        <CardDescription className="text-xs">{t('subtitle')}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        {isConfidential ? (
          <Alert data-testid="sign-quick-followup-confidential-notice">
            <AlertTitle>{t('confidentialTitle')}</AlertTitle>
            <AlertDescription>{t('confidentialBody')}</AlertDescription>
          </Alert>
        ) : (
          <div className="space-y-2.5" data-testid="sign-quick-followup-group-section">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <p className="text-xs font-medium text-foreground">{t('groupSectionTitle')}</p>
                <p className="text-xs text-muted-foreground">{t('groupZeroLeakHelp')}</p>
              </div>
              <Button
                type="button"
                variant={groupCopied ? 'secondary' : 'default'}
                className="h-auto min-h-11 whitespace-normal px-4 py-2"
                onClick={() => void handleCopyGroupProgress()}
                data-testid="sign-quick-followup-copy-group"
              >
                {groupCopied ? t('copyGroupCopied') : t('copyGroupButton')}
              </Button>
            </div>
            <pre
              className="max-h-44 overflow-y-auto whitespace-pre-wrap rounded-md border border-border/70 bg-muted/40 p-3 font-sans text-xs leading-relaxed text-foreground"
              data-testid="sign-quick-followup-group-preview"
            >
              {groupProgress.text}
            </pre>
          </div>
        )}

        <div className="space-y-2.5 border-t border-border/60 pt-3" data-testid="sign-quick-followup-signers-section">
          <div className="space-y-0.5">
            <p className="text-xs font-medium text-foreground">{t('perSignerTitle')}</p>
            <p className="text-xs text-muted-foreground">{t('perSignerWarningHelp')}</p>
          </div>

          <ul className="space-y-2">
            {pendingSigners.map(({ signer, isCurrentTurn, isWaitingInQueue }) => {
              const nudge = buildIndividualSignerNudge({
                envelopeTitle,
                signerName: signer.name,
                roleLabel: signer.roleLabel,
                isCurrentTurn,
                signerStatus: signer.status,
                locale,
              });
              const isBusy = busySignerId === signer.id;
              const isCopied = copiedSignerId === signer.id;

              return (
                <li
                  key={signer.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-background/60 px-3 py-2"
                  data-testid={`sign-quick-followup-signer-${signer.id}`}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-foreground">{signer.name}</span>
                      {signer.roleLabel ? (
                        <span className="text-xs text-muted-foreground">({signer.roleLabel})</span>
                      ) : null}
                      {routingMode === 'sequential' && isCurrentTurn ? (
                        <Badge variant="brand" className="text-xs">
                          {t('currentTurnBadge')}
                        </Badge>
                      ) : null}
                      {isWaitingInQueue ? (
                        <Badge variant="outline" className="text-xs">
                          {t('waitingQueueBadge')}
                        </Badge>
                      ) : null}
                      {signer.status === 'viewed' ? (
                        <Badge variant="outline" className="text-xs">
                          {t('viewedBadge')}
                        </Badge>
                      ) : null}
                    </div>
                  </div>

                  <Button
                    type="button"
                    variant={isCopied ? 'secondary' : 'outline'}
                    className="h-auto min-h-11 whitespace-normal px-3 py-2 text-left text-xs"
                    disabled={busySignerId !== null || isWaitingInQueue}
                    onClick={() => void handleCopyIndividualNudge(signer, isCurrentTurn)}
                    data-testid={`sign-quick-followup-copy-signer-${signer.id}`}
                  >
                    {isWaitingInQueue
                      ? t('waitingButtonLabel')
                      : isBusy
                        ? t('copyingSigner')
                        : isCopied
                          ? t('copiedSigner', { name: signer.name })
                          : nudge.privateLabel}
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      </CardContent>
    </Card>
  );
}
