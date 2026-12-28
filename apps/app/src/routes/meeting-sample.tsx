// SPDX-License-Identifier: AGPL-3.0-only
// Read-only sample meeting detail view (#6178): fixed Vietnamese script, canned minutes/decisions/action items,
// fictional names only, zero AI calls, disabled Create task / Send follow-up buttons, and 1-click permanent removal.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { getSampleMeetingData } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Empty, ErrorText, ListSkeleton, PageHeader } from '../components/ui.tsx';
import { clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';

const SAFE_ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const EN_LOCALE_RE = /^en(?:-|$)/i;

export function parseSafeSampleOrgSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (!SAFE_ORG_SLUG_RE.test(raw)) return null;
  return raw;
}

export function resolveSampleLocale(rawLocale: string | null | undefined): 'en' | 'vi' {
  return typeof rawLocale === 'string' && EN_LOCALE_RE.test(rawLocale.trim()) ? 'en' : 'vi';
}

export function formatSeconds(totalSeconds: number): string {
  const safe = typeof totalSeconds === 'number' && Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function sampleStatusQueryKey(orgSlug: string) {
  return [...orpc.meetings.sample.status.key(), { orgSlug }] as const;
}

interface DismissVars {
  slug: string;
  epoch: number;
}

export function MeetingSamplePage() {
  const t = useTranslations('meetings');
  const tCommon = useTranslations('common');
  const locale = resolveSampleLocale(useLocale());
  const navigate = useNavigate();
  const { slug: rawSlug } = useParams({ strict: false }) as { slug?: string };
  const activeSlug = parseSafeSampleOrgSlug(rawSlug);
  const sample = getSampleMeetingData(locale);
  const disabledActionsHintId = useId();

  const mountedRef = useRef(true);
  const activeSlugRef = useRef<string | null>(activeSlug);
  activeSlugRef.current = activeSlug;
  const prevSlugRef = useRef<string | null>(activeSlug);
  const dismissEpochRef = useRef(0);
  const dismissingRef = useRef(false);
  const [isDismissing, setIsDismissing] = useState(false);

  const statusQuery = useQuery({
    queryKey: activeSlug ? sampleStatusQueryKey(activeSlug) : (['meetings', 'sample', 'status', 'invalid-org'] as const),
    queryFn: () => {
      if (!activeSlug) throw new Error('invalid org slug');
      return clientForOrg(activeSlug).meetings.sample.status({});
    },
    enabled: activeSlug !== null,
  });

  const dismissMutation = useMutation({
    mutationFn: (vars: DismissVars) => clientForOrg(vars.slug).meetings.sample.dismiss({}),
    onSuccess: async (_data, vars) => {
      const stillCurrent = () =>
        mountedRef.current && activeSlugRef.current === vars.slug && dismissEpochRef.current === vars.epoch;
      queryClient.setQueryData(sampleStatusQueryKey(vars.slug), { dismissed: true });
      await queryClient.invalidateQueries({
        queryKey: sampleStatusQueryKey(vars.slug),
        refetchType: 'none',
      });
      if (!stillCurrent()) return;
      await queryClient.invalidateQueries({
        queryKey: orpc.meetings.sample.status.queryOptions({ input: {} }).queryKey,
        exact: true,
      });
      if (!stillCurrent()) return;
      toast(t('sample.removedToast'), 'success');
      void navigate({ to: '/$slug/meetings', params: { slug: vars.slug } });
    },
    onError: (err, vars) => {
      if (!mountedRef.current || activeSlugRef.current !== vars.slug || dismissEpochRef.current !== vars.epoch) return;
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, vars) => {
      if (activeSlugRef.current === vars.slug && dismissEpochRef.current === vars.epoch) {
        dismissingRef.current = false;
        if (mountedRef.current) {
          setIsDismissing(false);
        }
      }
    },
  });

  const resetDismissRef = useRef(dismissMutation.reset);
  resetDismissRef.current = dismissMutation.reset;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dismissEpochRef.current += 1;
      dismissingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevSlugRef.current === activeSlug) return;
    prevSlugRef.current = activeSlug;
    dismissEpochRef.current += 1;
    dismissingRef.current = false;
    setIsDismissing(false);
    resetDismissRef.current();
  }, [activeSlug]);

  const handleDismiss = () => {
    const targetSlug = activeSlugRef.current;
    if (!targetSlug || dismissingRef.current) return;
    dismissingRef.current = true;
    setIsDismissing(true);
    dismissMutation.mutate({ slug: targetSlug, epoch: dismissEpochRef.current });
  };

  if (activeSlug === null) {
    return (
      <div className="space-y-4">
        <PageHeader title={sample.title} inlineSubtitle={sample.heldAtLabel} />
        <ErrorText>{tCommon('notFound')}</ErrorText>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/"
            className={buttonVariants({ variant: 'ghost', className: 'max-md:min-h-11' })}
            data-testid="sample-meeting-invalid-org-back"
          >
            {t('sample.backToList')}
          </Link>
        </div>
      </div>
    );
  }

  if (statusQuery.isPending && !statusQuery.error) {
    return (
      <div className="space-y-4">
        <PageHeader title={sample.title} inlineSubtitle={sample.heldAtLabel} />
        <ListSkeleton />
      </div>
    );
  }

  if (statusQuery.error) {
    return (
      <div className="space-y-4">
        <PageHeader title={sample.title} inlineSubtitle={sample.heldAtLabel} />
        <ErrorText>{errorMessage(statusQuery.error)}</ErrorText>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              if (!statusQuery.isFetching) void statusQuery.refetch();
            }}
            disabled={statusQuery.isFetching}
            className="max-md:min-h-11"
            data-testid="sample-meeting-retry"
          >
            {tCommon('retry')}
          </Button>
          <Link
            to="/$slug/meetings"
            params={{ slug: activeSlug }}
            className={buttonVariants({ variant: 'ghost', className: 'max-md:min-h-11' })}
            data-testid="sample-meeting-error-back"
          >
            {t('sample.backToList')}
          </Link>
        </div>
      </div>
    );
  }

  if (statusQuery.data?.dismissed) {
    return (
      <div className="space-y-4">
        <PageHeader title={t('sample.removedTitle')} />
        <Empty
          title={t('sample.removedTitle')}
          hint={t('sample.removedHint')}
          action={
            <Link to="/$slug/meetings" params={{ slug: activeSlug }} className={buttonVariants({ variant: 'default', className: 'max-md:min-h-11' })}>
              {t('sample.backToList')}
            </Link>
          }
        />
      </div>
    );
  }

  const removeBusy = isDismissing || dismissMutation.isPending;

  return (
    <div className="space-y-4">
      <PageHeader
        title={sample.title}
        inlineSubtitle={`${sample.heldAtLabel} · ${t('sample.metaDuration', { duration: sample.durationLabel })}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" data-testid="sample-meeting-badge">
              {t('sample.badge')}
            </Badge>
            <Button
              type="button"
              variant="outline"
              onClick={handleDismiss}
              disabled={removeBusy}
              className="max-md:min-h-11"
              data-testid="sample-meeting-remove"
            >
              {removeBusy ? t('sample.removing') : t('sample.remove')}
            </Button>
            <Link
              to="/$slug/meetings"
              params={{ slug: activeSlug }}
              className={buttonVariants({ variant: 'ghost', className: 'max-md:min-h-11' })}
            >
              {t('sample.backToList')}
            </Link>
          </div>
        }
      />

      <Card data-testid="sample-meeting-notice">
        <CardContent className="space-y-1.5 pt-4 text-sm text-muted-foreground">
          <p className="text-foreground">{t('sample.readOnlyBanner')}</p>
          <p>{t('sample.metaSpeakers', { speakers: sample.speakersLabel })}</p>
          <p>{t('sample.metaVisibility', { visibility: sample.visibilityLabel })}</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>{t('sample.summaryHeading')}</CardTitle>
        </CardHeader>
        <CardContent className="text-sm text-foreground">
          <p>{sample.summary}</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>{t('sample.decisionsHeading')}</CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="list-disc space-y-1.5 pl-5 text-sm text-foreground">
            {sample.decisions.map((d, index) => (
              <li key={`${sample.id}-${locale}-decision-${index}-${d}`}>{d}</li>
            ))}
          </ul>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>{t('sample.actionsHeading')}</CardTitle>
          <CardDescription id={disabledActionsHintId}>{t('sample.disabledActionsHint')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <ul className="space-y-2.5">
            {sample.actionItems.map((item) => (
              <li key={item.id} className="rounded-md border border-border p-3 text-sm">
                <div className="font-medium text-foreground">{item.title}</div>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  <span>{t('sample.actionOwner', { owner: item.owner })}</span>
                  <span>{t('sample.actionDue', { due: item.dueLabel })}</span>
                  <span className="font-mono tabular-nums">{formatSeconds(item.transcriptSeconds)}</span>
                </div>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="button"
              variant="secondary"
              disabled
              aria-describedby={disabledActionsHintId}
              className="max-md:min-h-11"
              data-testid="sample-action-create-task"
            >
              {t('sample.createTask')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled
              aria-describedby={disabledActionsHintId}
              className="max-md:min-h-11"
              data-testid="sample-action-send-followup"
            >
              {t('sample.sendFollowup')}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>{t('sample.transcriptHeading')}</CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="space-y-2.5 text-sm">
            {sample.transcript.map((line) => (
              <li key={line.id} className="rounded-md border border-border/70 p-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span className="font-mono tabular-nums">{formatSeconds(line.startSeconds)}</span>
                  <span className="font-semibold text-foreground">{line.speaker}</span>
                </div>
                <p className="mt-1 text-foreground">{line.text}</p>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}
