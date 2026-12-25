// SPDX-License-Identifier: AGPL-3.0-only
// Per-Signer Delivery Channel & Signing Link Health Card (#12861, Wave 50C Slice 171).
// Renders on sent / in_progress envelopes with 100% deterministic status pills, delivery badges,
// ICT last-activity timestamps, validity window, and safe 1-click link/status actions.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import {
  buildSafeDeliveryStatusSummary,
  computeSignerDeliveryHealth,
  type DeliveryHealthLocale,
  type SignerDeliveryChannel,
  type SignerDeliveryHealthInputSigner,
  type SignerHealthStatus,
} from '../../features/sign/signer-delivery-health.ts';
import type { SignRoutingMode } from '../../lib/sign-fields.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { toast } from '../../lib/toast.ts';

export type CopySignerLinkOutcome = boolean | 'minted_copy_failed' | void;

export interface SignerDeliveryHealthCardProps {
  readonly orgSlug: string;
  readonly envelopeId: string;
  readonly envelopeTitle: string;
  readonly status: string;
  readonly routingMode: SignRoutingMode;
  readonly sourceKind?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly signers: readonly SignerDeliveryHealthInputSigner[];
  readonly canManageLinks: boolean;
  readonly currentUserId?: string | null | undefined;
  readonly activeInPersonSignerId?: string | null | undefined;
  readonly onCopySignerLink?: ((signerId: string) => CopySignerLinkOutcome | Promise<CopySignerLinkOutcome>) | undefined;
  readonly nowMs?: number | undefined;
}

function statusPillVariant(
  status: SignerHealthStatus,
): 'success' | 'brand' | 'warning' | 'destructive' | 'outline' {
  if (status === 'signed') return 'success';
  if (status === 'viewed') return 'brand';
  if (status === 'next_in_order') return 'warning';
  if (status === 'declined' || status === 'expired' || status === 'voided') return 'destructive';
  return 'outline';
}

function channelBadgeVariant(channel: SignerDeliveryChannel): 'secondary' | 'brand' | 'outline' {
  if (channel === 'email') return 'secondary';
  if (channel === 'zalo_link') return 'brand';
  return 'outline';
}

export function SignerDeliveryHealthCard({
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
  activeInPersonSignerId = null,
  onCopySignerLink,
  nowMs,
}: SignerDeliveryHealthCardProps) {
  const t = useTranslations('sign.deliveryHealth');
  const rawLocale = useLocale();
  const locale: DeliveryHealthLocale = rawLocale === 'en' ? 'en' : 'vi';

  const [busySignerId, setBusySignerId] = useState<string | null>(null);
  const [copiedSignerId, setCopiedSignerId] = useState<string | null>(null);
  const [summaryCopied, setSummaryCopied] = useState(false);
  const [announcement, setAnnouncement] = useState('');

  const scopeKeyRef = useRef(`${orgSlug}\0${envelopeId}`);
  const busySignerRef = useRef<string | null>(null);

  useEffect(() => {
    scopeKeyRef.current = `${orgSlug}\0${envelopeId}`;
    busySignerRef.current = null;
    setBusySignerId(null);
    setCopiedSignerId(null);
    setSummaryCopied(false);
    setAnnouncement('');
  }, [orgSlug, envelopeId]);

  const health = useMemo(
    () =>
      computeSignerDeliveryHealth({
        envelopeTitle,
        status,
        routingMode,
        sourceKind,
        expiresAt,
        signers,
        canManageLinks,
        currentUserId,
        activeInPersonSignerId,
        locale,
        nowMs,
      }),
    [
      envelopeTitle,
      status,
      routingMode,
      sourceKind,
      expiresAt,
      signers,
      canManageLinks,
      currentUserId,
      activeInPersonSignerId,
      locale,
      nowMs,
    ],
  );

  const safeSummary = useMemo(
    () =>
      buildSafeDeliveryStatusSummary({
        envelopeTitle,
        model: health,
        locale,
      }),
    [envelopeTitle, health, locale],
  );

  if (!health.eligible) {
    return null;
  }

  const validityLabel =
    health.validity.kind === 'expired'
      ? t('validityExpired')
      : health.validity.kind === 'hours' && health.validity.hoursRemaining !== null
        ? t('validityHours', { count: String(health.validity.hoursRemaining) })
        : health.validity.kind === 'days' && health.validity.daysRemaining !== null
          ? t('validityDays', { count: String(health.validity.daysRemaining) })
          : t('validityNone');

  const validityVariant: 'destructive' | 'warning' | 'outline' =
    health.validity.kind === 'expired'
      ? 'destructive'
      : health.validity.isExpiringSoon
        ? 'warning'
        : 'outline';

  const statusLabel = (pill: SignerHealthStatus): string => {
    if (pill === 'signed') return t('status.signed');
    if (pill === 'viewed') return t('status.viewed');
    if (pill === 'next_in_order') return t('status.nextInOrder');
    if (pill === 'declined') return t('status.declined');
    if (pill === 'expired') return t('status.expired');
    if (pill === 'voided') return t('status.voided');
    return t('status.waiting');
  };

  const channelLabel = (channel: SignerDeliveryChannel): string => {
    if (channel === 'email') return t('channel.email');
    if (channel === 'in_person') return t('channel.inPerson');
    return t('channel.zaloLink');
  };

  const handleCopySummary = async () => {
    if (!safeSummary.allowed || !safeSummary.text) return;
    const actionScope = scopeKeyRef.current;
    const copied = await copyTextToClipboard(safeSummary.text);
    if (scopeKeyRef.current !== actionScope) return;
    if (copied) {
      setSummaryCopied(true);
      setAnnouncement(t('announceSummaryCopied'));
      toast(t('toastSummaryCopied'));
    } else {
      setAnnouncement(t('copyFailed'));
      toast(t('copyFailed'), 'error');
    }
  };

  const handleCopyLink = async (signerId: string, signerName: string) => {
    if (!onCopySignerLink || busySignerRef.current !== null) return;
    const actionScope = scopeKeyRef.current;
    busySignerRef.current = signerId;
    setBusySignerId(signerId);
    try {
      const result = await onCopySignerLink(signerId);
      if (scopeKeyRef.current !== actionScope) return;
      if (result === 'minted_copy_failed') {
        setAnnouncement(t('copyFailedMintedLink'));
        return;
      }
      if (result === false) {
        setAnnouncement(t('copyFailed'));
        return;
      }
      setCopiedSignerId(signerId);
      const msg = health.confidentialSharingReminder
        ? t('announceConfidentialLinkCopied', { name: signerName })
        : t('announceLinkCopied', { name: signerName });
      setAnnouncement(msg);
    } catch {
      if (scopeKeyRef.current === actionScope) {
        setAnnouncement(t('copyFailed'));
        toast(t('copyFailed'), 'error');
      }
    } finally {
      if (scopeKeyRef.current === actionScope) {
        busySignerRef.current = null;
        setBusySignerId(null);
      }
    }
  };

  return (
    <Card className="min-w-0 border-border/80 bg-card shadow-sm" data-testid="signer-delivery-health-card">
      <div role="status" aria-live="polite" className="sr-only" data-testid="signer-delivery-health-live">
        {announcement}
      </div>

      <CardHeader className="space-y-2 pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <CardTitle className="text-sm font-semibold [overflow-wrap:anywhere] sm:text-base">
              {t('title')}
            </CardTitle>
            <CardDescription className="text-xs [overflow-wrap:anywhere]">
              {t('subtitle')}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" className="text-xs" data-testid="signer-delivery-progress-badge">
              {t('progressBadge', {
                signed: String(health.signedCount),
                total: String(health.totalActionable),
              })}
            </Badge>
            <Badge variant={validityVariant} className="text-xs" data-testid="signer-delivery-validity-badge">
              {validityLabel}
            </Badge>
          </div>
        </div>

        {safeSummary.allowed ? (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <p className="min-w-0 flex-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {t('linkSafetyHint')}
            </p>
            <Button
              type="button"
              variant={summaryCopied ? 'secondary' : 'outline'}
              size="sm"
              className="h-auto min-h-11 whitespace-normal px-3 py-2 text-xs"
              onClick={() => void handleCopySummary()}
              data-testid="signer-delivery-copy-summary"
            >
              {summaryCopied ? t('summaryCopiedButton') : t('copySummaryButton')}
            </Button>
          </div>
        ) : null}
      </CardHeader>

      <CardContent className="space-y-3">
        {health.confidentialSharingReminder ? (
          <Alert data-testid="signer-delivery-confidential-reminder">
            <AlertTitle className="[overflow-wrap:anywhere]">{t('confidentialTitle')}</AlertTitle>
            <AlertDescription className="[overflow-wrap:anywhere]">
              {t('confidentialBody')}
            </AlertDescription>
          </Alert>
        ) : null}

        <ul className="space-y-2" data-testid="signer-delivery-health-list">
          {health.rows.map((row) => {
            const isBusy = busySignerId === row.id;
            const isCopied = copiedSignerId === row.id;

            return (
              <li
                key={row.id}
                className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/30 p-3 sm:flex-row sm:items-center sm:justify-between"
                data-testid={`signer-delivery-row-${row.id}`}
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {routingMode === 'sequential' ? (
                      <Badge variant="outline" className="text-xs">
                        #{row.routingOrder}
                      </Badge>
                    ) : null}
                    <span className="min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                      {row.name}
                    </span>
                    {row.roleLabel ? (
                      <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        ({row.roleLabel})
                      </span>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      variant={statusPillVariant(row.statusPill)}
                      className="text-xs"
                      data-testid={`signer-delivery-status-${row.id}`}
                    >
                      {statusLabel(row.statusPill)}
                    </Badge>
                    <Badge
                      variant={channelBadgeVariant(row.channel)}
                      className="text-xs"
                      data-testid={`signer-delivery-channel-${row.id}`}
                    >
                      {channelLabel(row.channel)}
                    </Badge>
                    {row.requireEmailOtp ? (
                      <Badge variant="outline" className="text-xs">
                        {t('otpBadge')}
                      </Badge>
                    ) : null}
                    {row.deliveryIssue ? (
                      <Badge
                        variant="destructive"
                        className="text-xs"
                        data-testid={`signer-delivery-issue-${row.id}`}
                      >
                        {t('emailIssueBadge')}
                      </Badge>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span
                      className="[overflow-wrap:anywhere]"
                      data-testid={`signer-delivery-activity-${row.id}`}
                    >
                      {row.lastActivityIct
                        ? t('lastActivityValue', { time: row.lastActivityIct })
                        : t('lastActivityNone')}
                    </span>
                    {row.contactSummary ? (
                      <span className="[overflow-wrap:anywhere]">{row.contactSummary}</span>
                    ) : null}
                  </div>
                </div>

                {row.canCopyLink && onCopySignerLink ? (
                  <div className="flex shrink-0 flex-col items-stretch gap-1 sm:items-end">
                    <Button
                      type="button"
                      variant={isCopied ? 'secondary' : 'outline'}
                      size="sm"
                      disabled={isBusy}
                      aria-label={t('copyLinkAria', { name: row.name })}
                      className="h-auto min-h-11 w-full whitespace-normal px-3 py-2 text-xs sm:w-auto"
                      onClick={() => void handleCopyLink(row.id, row.name)}
                      data-testid={`signer-delivery-copy-link-${row.id}`}
                    >
                      {isBusy
                        ? t('copyingLinkButton')
                        : isCopied
                          ? t('linkCopiedButton')
                          : t('copyLinkButton')}
                    </Button>
                    {health.confidentialSharingReminder ? (
                      <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        {t('confidentialCopyNote')}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
