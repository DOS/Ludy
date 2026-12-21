// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36B Slice 3 (#11179): On-demand metered @Vy Omnichannel Approval-Reminder &
// Portal-Update Drafter bar for PortalNotificationComposeDialog (aiDraftSlot).
//
// Guardrails:
// - Strictly Vy (gm) only; zero auto-spend on mount; zero DB writes; zero auto-send.
// - ZNS Safety Rule: when channel === 'zns', renders a clear non-AI server-owned notice
//   with no draft button and zero RPC/AI spend.
// - >= 44px (min-h-11) mobile touch targets, semantic theme tokens only, VI/EN i18n parity.
// - Strictly discards stale responses across org switch, project/link/target/channel change,
//   cache-epoch bump, newer request sequence, or unmount.
import { useQueryClient } from '@tanstack/react-query';
import type {
  PortalNotificationChannelContract,
  PortalNotificationTargetKindContract,
  PortalNotificationVyAiState,
  PortalNotificationVyDraftResult,
  PortalNotificationVyTone,
} from '@ludy/kernel-contract';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import * as apiModule from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import {
  captureCurrentOrg,
  isSameProjectOrgEpoch,
  type ProjectOrgEpochGuard,
} from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export interface PortalNotificationVyDraftApplyPayload {
  subject?: string;
  bodyText: string;
  tainted: boolean;
}

export interface PortalNotificationVyBarProps {
  slug?: string | undefined;
  projectId: string;
  portalLinkId: string;
  targetKind: PortalNotificationTargetKindContract;
  targetId?: string | null | undefined;
  channel: PortalNotificationChannelContract;
  disabled?: boolean | undefined;
  onApplyDraft: (draft: PortalNotificationVyDraftApplyPayload) => void;
}

export type PortalNotificationVyFallbackNoticeKey =
  | 'fallbackAiOff'
  | 'fallbackPaused'
  | 'fallbackBudget'
  | 'fallbackBusy'
  | 'fallbackForbidden'
  | 'fallbackRefused'
  | 'fallbackUnavailable'
  | 'znsNotice';

export function resolvePortalNotificationVyFallbackKey(
  aiState: PortalNotificationVyAiState,
): PortalNotificationVyFallbackNoticeKey | null {
  switch (aiState) {
    case 'off':
      return 'fallbackAiOff';
    case 'paused':
      return 'fallbackPaused';
    case 'budget':
      return 'fallbackBudget';
    case 'busy':
      return 'fallbackBusy';
    case 'forbidden':
      return 'fallbackForbidden';
    case 'refused':
      return 'fallbackRefused';
    case 'failed':
      return 'fallbackUnavailable';
    case 'zns_deterministic':
      return 'znsNotice';
    case 'ok':
      return null;
  }
}

function resolveVyClient(slug: string | undefined): typeof apiModule.client {
  if (slug) {
    try {
      if (typeof apiModule.clientForOrg === 'function') {
        return apiModule.clientForOrg(slug);
      }
    } catch {
      // Partial test mocks of lib/api.ts may omit clientForOrg; fall back to client.
    }
  }
  return apiModule.client;
}

function safeErrorMessage(err: unknown): string {
  try {
    if (typeof apiModule.errorMessage === 'function') {
      return apiModule.errorMessage(err);
    }
  } catch {
    // Partial test mocks of lib/api.ts may omit errorMessage.
  }
  return err instanceof Error ? err.message : String(err);
}

export function PortalNotificationVyBar({
  slug,
  projectId,
  portalLinkId,
  targetKind,
  targetId = null,
  channel,
  disabled = false,
  onApplyDraft,
}: PortalNotificationVyBarProps) {
  const t = useTranslations('projects.portal.notificationVy');
  const localeRaw = useLocale();
  const locale: 'vi' | 'en' = localeRaw.toLowerCase().startsWith('en') ? 'en' : 'vi';
  const queryClient = useQueryClient();

  const [tone, setTone] = useState<PortalNotificationVyTone>('polite');
  const [pending, setPending] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [result, setResult] = useState<PortalNotificationVyDraftResult | null>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const requestSeqRef = useRef(0);
  const scopeRef = useRef({ slug, projectId, portalLinkId, targetKind, targetId, channel });
  scopeRef.current = { slug, projectId, portalLinkId, targetKind, targetId, channel };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inFlightRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    inFlightRef.current = false;
    requestSeqRef.current += 1;
    setPending(false);
    setErrorText(null);
    setResult(null);
  }, [slug, projectId, portalLinkId, targetKind, targetId, channel]);

  if (channel === 'zns') {
    return (
      <div
        role="status"
        data-testid="portal-notification-vy-zns-notice"
        className="rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground"
      >
        {t('znsNotice')}
      </div>
    );
  }

  const isDisabled = disabled || pending;

  const handleDraft = async () => {
    if (isDisabled || inFlightRef.current) return;
    inFlightRef.current = true;
    const reqSeq = requestSeqRef.current + 1;
    requestSeqRef.current = reqSeq;

    const capturedSlug = slug;
    const capturedProjectId = projectId;
    const capturedPortalLinkId = portalLinkId;
    const capturedTargetKind = targetKind;
    const capturedTargetId = targetId ?? null;
    const capturedChannel = channel;
    const guard: ProjectOrgEpochGuard = {
      originOrg: captureCurrentOrg(),
      originEpoch: getCacheEpoch(queryClient),
    };

    setPending(true);
    setErrorText(null);

    try {
      const orgClient = resolveVyClient(capturedSlug);
      const response = await orgClient.projects.portal.notifications.vyDraft({
        projectId: capturedProjectId,
        portalLinkId: capturedPortalLinkId,
        targetKind: capturedTargetKind,
        ...(capturedTargetId ? { targetId: capturedTargetId } : {}),
        channel: capturedChannel,
        tone,
        locale,
      });

      const isFresh =
        mountedRef.current &&
        requestSeqRef.current === reqSeq &&
        scopeRef.current.slug === capturedSlug &&
        scopeRef.current.projectId === capturedProjectId &&
        scopeRef.current.portalLinkId === capturedPortalLinkId &&
        scopeRef.current.targetKind === capturedTargetKind &&
        (scopeRef.current.targetId ?? null) === capturedTargetId &&
        scopeRef.current.channel === capturedChannel &&
        isSameProjectOrgEpoch(queryClient, guard);

      if (!isFresh) {
        if (mountedRef.current && requestSeqRef.current === reqSeq) {
          inFlightRef.current = false;
          setPending(false);
        }
        return;
      }

      inFlightRef.current = false;
      setResult(response);
      setPending(false);
    } catch (err: unknown) {
      const isFresh =
        mountedRef.current &&
        requestSeqRef.current === reqSeq &&
        scopeRef.current.slug === capturedSlug &&
        scopeRef.current.projectId === capturedProjectId &&
        scopeRef.current.portalLinkId === capturedPortalLinkId &&
        scopeRef.current.targetKind === capturedTargetKind &&
        (scopeRef.current.targetId ?? null) === capturedTargetId &&
        scopeRef.current.channel === capturedChannel &&
        isSameProjectOrgEpoch(queryClient, guard);

      if (!isFresh) {
        if (mountedRef.current && requestSeqRef.current === reqSeq) {
          inFlightRef.current = false;
          setPending(false);
        }
        return;
      }

      inFlightRef.current = false;
      setErrorText(safeErrorMessage(err));
      setPending(false);
    }
  };

  const handleDismiss = () => {
    inFlightRef.current = false;
    requestSeqRef.current += 1;
    setPending(false);
    setErrorText(null);
    setResult(null);
  };

  const handleApply = () => {
    if (!result) return;
    onApplyDraft({
      ...(channel === 'email' && result.subject ? { subject: result.subject } : {}),
      bodyText: result.bodyText,
      tainted: result.tainted,
    });
    toast(t('appliedToast'), 'success');
  };

  const fallbackKey = result ? resolvePortalNotificationVyFallbackKey(result.aiState) : null;

  return (
    <section
      aria-label={t('regionLabel')}
      data-testid="portal-notification-vy-bar"
      className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="group"
          aria-label={t('toneGroupLabel')}
          className="inline-flex items-center gap-1 rounded-md border border-border bg-background p-0.5"
        >
          <Button
            type="button"
            size="sm"
            variant={tone === 'polite' ? 'secondary' : 'ghost'}
            aria-pressed={tone === 'polite'}
            disabled={isDisabled}
            data-testid="portal-notification-vy-tone-polite"
            className="min-h-11 px-3 text-xs"
            onClick={() => setTone('polite')}
          >
            {t('tonePolite')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={tone === 'firm' ? 'secondary' : 'ghost'}
            aria-pressed={tone === 'firm'}
            disabled={isDisabled}
            data-testid="portal-notification-vy-tone-firm"
            className="min-h-11 px-3 text-xs"
            onClick={() => setTone('firm')}
          >
            {t('toneFirm')}
          </Button>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          loading={pending}
          disabled={isDisabled}
          data-testid="portal-notification-vy-trigger"
          className="min-h-11 max-w-full gap-1.5 px-3 text-xs"
          onClick={() => {
            void handleDraft();
          }}
        >
          <ProjectIcon name="sparkles" className="size-4 shrink-0 text-primary" />
          <span className="truncate">{pending ? t('loading') : t('triggerButton')}</span>
        </Button>
      </div>

      {errorText && (
        <div data-testid="portal-notification-vy-error">
          <ErrorText>{errorText}</ErrorText>
        </div>
      )}

      {result && (
        <ProposalSurface
          as="div"
          proposed={result.source === 'ai'}
          data-testid="portal-notification-vy-surface"
          className="space-y-2.5"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <CoworkerAttribution
              coworker="gm"
              title={t('proposalTitle')}
              titleAs="h3"
              badgeLabel={result.source === 'ai' ? t('badgeAi') : t('badgeDeterministic')}
              badgeVariant={result.source === 'ai' ? 'proposal' : 'secondary'}
              badgeTestId="portal-notification-vy-source-badge"
              tag={result.source === 'ai' ? 'ai' : 'rule'}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="portal-notification-vy-dismiss"
              className="min-h-11 px-3 text-xs"
              onClick={handleDismiss}
            >
              {t('dismissButton')}
            </Button>
          </div>

          <div
            role="status"
            data-testid="portal-notification-vy-tainted-notice"
            className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
          >
            {t('taintedNotice')}
          </div>

          {fallbackKey && (
            <p
              role="status"
              data-testid="portal-notification-vy-fallback-notice"
              className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground"
            >
              {t(fallbackKey)}
            </p>
          )}

          {channel === 'email' && result.subject && (
            <div className="space-y-1">
              <p className="text-xs font-medium text-muted-foreground">{t('subjectPreviewLabel')}</p>
              <p
                data-testid="portal-notification-vy-subject-preview"
                className="break-words rounded-md border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground"
              >
                {result.subject}
              </p>
            </div>
          )}

          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">{t('bodyPreviewLabel')}</p>
            <p
              data-testid="portal-notification-vy-body-preview"
              className="break-words whitespace-pre-line rounded-md border border-border bg-card px-2.5 py-2 text-xs leading-relaxed text-foreground"
            >
              {result.bodyText}
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={disabled}
              data-testid="portal-notification-vy-apply"
              className="min-h-11 px-4 text-xs"
              onClick={handleApply}
            >
              {t('applyButton')}
            </Button>
          </div>
        </ProposalSurface>
      )}
    </section>
  );
}
