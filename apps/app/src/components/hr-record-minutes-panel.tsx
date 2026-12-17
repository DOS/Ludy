// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice C): HR record panel (candidate or employee) displaying frozen
// published meeting minutes copies, consent metadata, Vy provenance, source status notes,
// and detach/remove action. Restricted to org owners and admins; sensitive read audited.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type { HrMinutesCopyView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText } from './ui.tsx';

type HrRecordMinutesPanelProps =
  | { candidateId: string; employeeId?: never }
  | { employeeId: string; candidateId?: never };

export function HrRecordMinutesPanel(props: HrRecordMinutesPanelProps) {
  const t = useTranslations('hrMinutesCopy');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const isManager = orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin';
  const input =
    props.candidateId !== undefined ? { candidateId: props.candidateId } : { employeeId: props.employeeId };

  const listQuery = useQuery({
    ...orpc.hr.minutesCopy.list.queryOptions({ input }),
    enabled: isManager,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  const remove = useMutation({
    mutationFn: (copyId: string) => orpc.hr.minutesCopy.delete.call({ copyId }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _copyId, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('removed'), 'success');
      await queryClient.invalidateQueries({ queryKey: orpc.hr.minutesCopy.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesHr.key() });
    },
    onError: (err, _copyId, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('removeFailed', { message: errorMessage(err) }), 'error');
    },
  });

  if (!isManager) return null;

  const items: readonly HrMinutesCopyView[] = listQuery.data?.items ?? [];

  return (
    <section className="mt-4 border-t pt-4" data-testid="hr-record-minutes-panel">
      <div className="mb-2 space-y-1">
        <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
        <p className="text-xs text-muted-foreground">{t('hint')}</p>
      </div>

      {listQuery.error ? (
        <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
      ) : listQuery.isPending ? (
        <div
          className="space-y-2 rounded-md bg-muted/30 p-3"
          aria-busy="true"
          data-testid="hr-record-minutes-skeleton"
        >
          <span className="sr-only">{tCommon('loading')}</span>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5">
              <Skeleton className="h-5 w-20 rounded-full" />
              <Skeleton className="h-5 w-10 rounded-full" />
              <Skeleton className="h-5 w-28 rounded-full" />
            </div>
            <Skeleton className="h-7 w-20 rounded-md" />
          </div>
          <Skeleton className="h-3.5 w-72 max-w-full" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-4/5" />
        </div>
      ) : items.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="hr-record-minutes-empty">
          {t('empty')}
        </p>
      ) : (
        <>
          {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
          <div className="divide-y divide-border rounded-md bg-muted/30">
            {items.map((item) => (
              <article
                key={item.id}
                className="space-y-2 p-3 text-sm"
                data-testid="hr-record-minutes-card"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline">{t(`kinds.${item.kind}`)}</Badge>
                    <Badge variant="secondary">{item.language.toUpperCase()}</Badge>
                    {item.feature !== 'manual' && <Badge variant="outline">{t('vyBadge')}</Badge>}
                    {item.erasedAt !== null ? (
                      <Badge variant="destructive" data-testid="hr-record-minutes-erased-badge">
                        {t('erasedBadge')}
                      </Badge>
                    ) : (
                      <Badge
                        variant={item.sourceStatus === 'current' ? 'secondary' : 'warning'}
                        data-testid="hr-record-minutes-source-status"
                      >
                        {t(`sourceStatus.${item.sourceStatus}`)}
                      </Badge>
                    )}
                  </div>
                  <ConfirmDialog
                    title={t('removeAction')}
                    description={t('removeConfirmText')}
                    confirm={t('removeConfirmButton')}
                    cancel={t('cancel')}
                    destructive
                    disabled={remove.isPending}
                    onConfirm={() => remove.mutate(item.id)}
                    render={
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 sm:min-h-0"
                        loading={remove.isPending && remove.variables === item.id}
                        disabled={remove.isPending}
                        data-testid={`hr-record-minutes-remove-${item.id}`}
                      />
                    }
                  >
                    {t('removeAction')}
                  </ConfirmDialog>
                </div>

                <p className="text-xs text-muted-foreground" data-testid="hr-record-minutes-consent">
                  {t('consentSummary', {
                    subject: item.consentSubjectName,
                    method: t(`consentMethods.${item.consentMethod}`),
                    version: item.consentNoticeVersion,
                    by: item.consentConfirmedByName ?? item.consentConfirmedBy,
                    at: f.dateTime(item.consentConfirmedAt),
                  })}
                </p>

                {item.erasedAt === null && (
                  <div className="space-y-2">
                    <div>
                      <p className="text-xs font-medium text-muted-foreground">{t('summaryLabel')}</p>
                      <p className="whitespace-pre-wrap text-foreground" data-testid="hr-record-minutes-summary">
                        {item.summary}
                      </p>
                    </div>

                    {item.decisions.length > 0 && (
                      <div>
                        <p className="text-xs font-medium text-muted-foreground">{t('decisionsLabel')}</p>
                        <ul className="list-disc space-y-0.5 pl-5 text-foreground">
                          {item.decisions.map((decision, idx) => (
                            <li key={`${item.id}-d-${idx}`}>{decision}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {item.actionItems.length > 0 && (
                      <div>
                        <p className="text-xs font-medium text-muted-foreground">{t('actionItemsLabel')}</p>
                        <ul className="list-disc space-y-0.5 pl-5 text-foreground">
                          {item.actionItems.map((act, idx) => {
                            const meta = [act.who, act.when].filter(Boolean).join(' · ');
                            return (
                              <li key={`${item.id}-a-${idx}`}>
                                {act.title}
                                {meta ? ` (${meta})` : ''}
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
