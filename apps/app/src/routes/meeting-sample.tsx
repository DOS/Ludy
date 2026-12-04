// SPDX-License-Identifier: AGPL-3.0-only
// Read-only sample meeting detail view (#6178): fixed Vietnamese script, canned minutes/decisions/action items,
// fictional names only, zero AI calls, disabled Create task / Send follow-up buttons, and 1-click permanent removal.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import { getSampleMeetingData } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Empty, ErrorText, ListSkeleton, PageHeader } from '../components/ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';

function formatSeconds(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function MeetingSamplePage() {
  const t = useTranslations('meetings');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const navigate = useNavigate();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const sample = getSampleMeetingData(locale);

  const statusQuery = useQuery(orpc.meetings.sample.status.queryOptions({ input: {} }));

  const dismissMutation = useMutation({
    mutationFn: () => orpc.meetings.sample.dismiss.call({}),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.sample.status.key() });
      toast(t('sample.removedToast'), 'success');
      void navigate({ to: '/o/$slug/meetings', params: { slug } });
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  if (statusQuery.isPending && !statusQuery.error) {
    return (
      <div className="space-y-4">
        <PageHeader title={sample.title} subtitle={sample.heldAtLabel} />
        <ListSkeleton />
      </div>
    );
  }

  if (statusQuery.error) {
    return (
      <div className="space-y-4">
        <PageHeader title={sample.title} subtitle={sample.heldAtLabel} />
        <ErrorText>{errorMessage(statusQuery.error)}</ErrorText>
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
            <Link to="/o/$slug/meetings" params={{ slug }} className={buttonVariants({ variant: 'default', className: 'max-md:min-h-11' })}>
              {t('sample.backToList')}
            </Link>
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title={sample.title}
        subtitle={`${sample.heldAtLabel} · ${t('sample.metaDuration', { duration: sample.durationLabel })}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" data-testid="sample-meeting-badge">
              {t('sample.badge')}
            </Badge>
            <Button
              type="button"
              variant="outline"
              onClick={() => dismissMutation.mutate()}
              disabled={dismissMutation.isPending}
              className="max-md:min-h-11"
              data-testid="sample-meeting-remove"
            >
              {dismissMutation.isPending ? t('sample.removing') : t('sample.remove')}
            </Button>
            <Link
              to="/o/$slug/meetings"
              params={{ slug }}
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
            {sample.decisions.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>{t('sample.actionsHeading')}</CardTitle>
          <CardDescription id="sample-disabled-actions-hint">{t('sample.disabledActionsHint')}</CardDescription>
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
              aria-describedby="sample-disabled-actions-hint"
              className="max-md:min-h-11"
              data-testid="sample-action-create-task"
            >
              {t('sample.createTask')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled
              aria-describedby="sample-disabled-actions-hint"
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
