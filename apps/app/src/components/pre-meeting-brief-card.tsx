// SPDX-License-Identifier: AGPL-3.0-only
// Wake-driven Dy pre-meeting brief draft card (#9751, docs/plan/crm.md §10.4):
// Renders pre-staged pre-meeting briefs using ProposalSurface + CoworkerAttribution (coworker="sales"),
// highlighting deal history, open next steps, recent activity, and configurable quiet-customer risk alerts,
// with 1-click acknowledge/dismiss and deterministic AI-off fallback labeling. Strictly zero coworker chat buttons.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { PreMeetingBriefItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';

export interface PreMeetingBriefCardProps {
  brief: PreMeetingBriefItem;
  slug?: string | undefined;
  canEdit: boolean;
  compact?: boolean | undefined;
  busy?: boolean | undefined;
  error?: unknown;
  onAcknowledge: (briefId: string) => void;
  onDismiss: (briefId: string) => void;
}

export function PreMeetingBriefCard({
  brief,
  slug,
  canEdit,
  compact = false,
  busy = false,
  error,
  onAcknowledge,
  onDismiss,
}: PreMeetingBriefCardProps) {
  const t = useTranslations('deals.preMeetingBrief');
  const f = useFormat();

  const badgeLabel = brief.origin === 'ai' ? t('badgeAi') : t('badgeFallback');
  const targetLabel = brief.targetKind === 'booking' ? t('targetBooking') : t('targetMeeting');
  const startsFormatted = f.dateTime(brief.targetStartsAt);
  const { facts } = brief;

  return (
    <ProposalSurface
      as="article"
      proposed={brief.status === 'pending'}
      data-testid="pre-meeting-brief-card"
      data-brief-id={brief.id}
      data-origin={brief.origin}
      className={compact ? 'space-y-2.5 p-3' : 'space-y-3 p-4'}
    >
      <CoworkerAttribution
        coworker="sales"
        title={t('cardTitle', { party: brief.partyName })}
        titleAs="h3"
        badgeLabel={badgeLabel}
        badgeVariant={brief.origin === 'ai' ? 'proposal' : 'secondary'}
        badgeTestId="pre-meeting-brief-origin-badge"
        source={t('targetMeta', { kind: targetLabel, when: startsFormatted })}
        sourceTestId="pre-meeting-brief-meta"
        aside={
          brief.quietDays !== null ? (
            <Badge variant="warning" data-testid="pre-meeting-brief-quiet-alert">
              {t('quietAlertBadge', { days: String(brief.quietDays), threshold: String(brief.quietThresholdDays) })}
            </Badge>
          ) : undefined
        }
      />

      <p className="text-sm text-foreground" data-testid="pre-meeting-brief-summary">
        {brief.summary}
      </p>

      <div className="space-y-1">
        <p className="text-xs font-medium text-muted-foreground">{t('pointsTitle')}</p>
        <ul className="list-disc space-y-1 pl-4 text-sm text-foreground" data-testid="pre-meeting-brief-points">
          {brief.points.map((point, index) => (
            <li key={`${brief.id}-p-${index}`}>{point}</li>
          ))}
        </ul>
      </div>

      <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" data-testid="pre-meeting-brief-facts">
        <div className="flex items-center gap-1">
          <dt className="font-medium text-foreground">{t('factDeals')}:</dt>
          <dd className="tabular-nums">{facts.openDealsCount}</dd>
        </div>
        <div className="flex items-center gap-1">
          <dt className="font-medium text-foreground">{t('factNextSteps')}:</dt>
          <dd className="tabular-nums">{facts.openNextStepsCount}</dd>
        </div>
        <div className="flex items-center gap-1">
          <dt className="font-medium text-foreground">{t('factActivity')}:</dt>
          <dd className="tabular-nums">
            {facts.recentActivity.lastOn
              ? t('factActivityWithDate', {
                  count: String(facts.recentActivity.count),
                  date: f.date(facts.recentActivity.lastOn),
                })
              : String(facts.recentActivity.count)}
          </dd>
        </div>
        {facts.latestQuote && (
          <div className="flex items-center gap-1">
            <dt className="font-medium text-foreground">{t('factQuote')}:</dt>
            <dd className="tabular-nums">
              {facts.latestQuote.label} · {f.money(facts.latestQuote.total)}
            </dd>
          </div>
        )}
      </dl>

      {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          {slug && brief.dealId && (
            <Link
              to="/$slug/deals"
              params={{ slug }}
              search={{ deal: brief.dealId }}
              className={buttonVariants({ variant: 'ghost', size: 'sm', className: 'max-md:min-h-11 max-md:min-w-11' })}
              data-testid="pre-meeting-brief-open-deal"
            >
              {t('openDeal')}
            </Link>
          )}
          {slug && brief.targetKind === 'meeting' && (
            <Link
              to="/$slug/meetings/$id"
              params={{ slug, id: brief.targetId }}
              className={buttonVariants({ variant: 'ghost', size: 'sm', className: 'max-md:min-h-11 max-md:min-w-11' })}
              data-testid="pre-meeting-brief-open-meeting"
            >
              {t('openMeeting')}
            </Link>
          )}
          {slug && brief.targetKind === 'booking' && (
            <Link
              to="/$slug/bookings"
              params={{ slug }}
              className={buttonVariants({ variant: 'ghost', size: 'sm', className: 'max-md:min-h-11 max-md:min-w-11' })}
              data-testid="pre-meeting-brief-open-booking"
            >
              {t('openBooking')}
            </Link>
          )}
        </div>
        {canEdit && brief.status === 'pending' && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={busy}
              className="max-md:min-h-11 max-md:min-w-11"
              data-testid="pre-meeting-brief-acknowledge"
              onClick={() => onAcknowledge(brief.id)}
            >
              {t('acknowledge')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              className="max-md:min-h-11 max-md:min-w-11"
              data-testid="pre-meeting-brief-dismiss"
              onClick={() => onDismiss(brief.id)}
            >
              {t('dismiss')}
            </Button>
          </div>
        )}
      </div>
    </ProposalSurface>
  );
}

export interface PreMeetingBriefSectionProps {
  slug?: string | undefined;
  dealId?: string | undefined;
  partyId?: string | undefined;
  meetingId?: string | undefined;
  bookingId?: string | undefined;
  canEdit: boolean;
  compact?: boolean | undefined;
}

function PreMeetingBriefList({
  items,
  notice,
  setNotice,
  slug,
  canEdit,
  compact,
}: {
  items: readonly PreMeetingBriefItem[];
  notice: string | null;
  setNotice: (next: string | null) => void;
  slug?: string | undefined;
  canEdit: boolean;
  compact: boolean;
}) {
  const t = useTranslations('deals.preMeetingBrief');
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.preMeetingBriefs.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.today.list.key() });
  };

  const acknowledge = useMutation(
    orpc.crm.preMeetingBriefs.acknowledge.mutationOptions({
      onSuccess: () => {
        setNotice(t('acknowledgedNotice'));
        invalidate();
      },
    }),
  );

  const dismiss = useMutation(
    orpc.crm.preMeetingBriefs.dismiss.mutationOptions({
      onSuccess: () => {
        setNotice(t('dismissedNotice'));
        invalidate();
      },
    }),
  );

  return (
    <section className="space-y-2.5" aria-label={t('sectionLabel')} data-testid="pre-meeting-brief-section">
      {notice && (
        <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="pre-meeting-brief-status">
          {notice}
        </p>
      )}
      {items.map((brief) => {
        const isPendingThis =
          (acknowledge.isPending && acknowledge.variables?.briefId === brief.id) ||
          (dismiss.isPending && dismiss.variables?.briefId === brief.id);
        const cardError =
          acknowledge.variables?.briefId === brief.id
            ? acknowledge.error
            : dismiss.variables?.briefId === brief.id
              ? dismiss.error
              : undefined;
        return (
          <PreMeetingBriefCard
            key={brief.id}
            brief={brief}
            slug={slug}
            canEdit={canEdit}
            compact={compact}
            busy={isPendingThis}
            error={cardError}
            onAcknowledge={(briefId) => {
              setNotice(null);
              acknowledge.mutate({ briefId });
            }}
            onDismiss={(briefId) => {
              setNotice(null);
              dismiss.mutate({ briefId });
            }}
          />
        );
      })}
    </section>
  );
}

export function PreMeetingBriefSection({
  slug,
  dealId,
  partyId,
  meetingId,
  bookingId,
  canEdit,
  compact = false,
}: PreMeetingBriefSectionProps) {
  const [notice, setNotice] = useState<string | null>(null);
  const input = {
    ...(dealId ? { dealId } : {}),
    ...(partyId ? { partyId } : {}),
    ...(meetingId ? { meetingId } : {}),
    ...(bookingId ? { bookingId } : {}),
    status: 'pending' as const,
    limit: compact ? 5 : 10,
  };

  const query = useQuery({
    ...orpc.crm.preMeetingBriefs.list.queryOptions({ input }),
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const items = query.data?.items ?? [];
  if (items.length === 0 && !notice) return null;

  return (
    <PreMeetingBriefList
      items={items}
      notice={notice}
      setNotice={setNotice}
      slug={slug}
      canEdit={canEdit}
      compact={compact}
    />
  );
}
