// SPDX-License-Identifier: AGPL-3.0-only
// Public read-only Client Portal view (/-/portal/:token, Refs #5893, parent #2603, ADR-0062).
// Zero internal workspace chrome, zero links to /o/$slug/*, POST-only token lookup, noindex meta.
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useTranslations } from 'use-intl';
import { vietnamToday, type ProjectPortalPublicTask, type ProjectPortalPublicView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Empty, ErrorText, PageSkeleton, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { addNoindexMeta } from '../lib/minutes-link.ts';
import { groupPortalTasksByStatus, loadProjectPortalView } from '../lib/project-portal.ts';

export type PublicPortalState =
  | { kind: 'loading' }
  | { kind: 'ok'; view: ProjectPortalPublicView }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

function statusBadgeVariant(status: ProjectPortalPublicTask['status']): 'default' | 'secondary' | 'outline' | 'destructive' {
  if (status === 'done') return 'default';
  if (status === 'in_progress' || status === 'in_review') return 'secondary';
  if (status === 'cancelled') return 'destructive';
  return 'outline';
}

export function PublicPortalView({
  state,
  onRetry,
}: {
  state: PublicPortalState;
  onRetry?: (() => void) | undefined;
}) {
  const t = useTranslations('projects.portal.public');
  const tStatus = useTranslations('tasks.status');
  const f = useFormat();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));
  const view = state.kind === 'ok' ? state.view : null;
  const openView = view && !view.requiresEmailOtp ? view : null;
  const grouped = openView ? groupPortalTasksByStatus(openView.tasks) : [];
  const doneCount = openView ? openView.tasks.filter((item) => item.status === 'done').length : 0;

  return (
    <main className="mx-auto min-h-screen max-w-3xl space-y-6 bg-background px-4 py-6 text-foreground" data-testid="client-portal-page">
      <ScreenTitle name={openView ? openView.portalLabel : t('heading')} />
      {!view && (
        <header className="space-y-1">
          <h1 className="break-words text-xl font-semibold text-foreground">{t('heading')}</h1>
        </header>
      )}

      {state.kind === 'loading' && (
        <div data-testid="client-portal-loading">
          <PageSkeleton />
        </div>
      )}

      {state.kind === 'invalid' && (
        <div
          className="space-y-2 rounded-lg border border-border bg-card p-6 text-sm text-muted-foreground"
          role="alert"
          data-testid="client-portal-invalid"
        >
          <p className="font-medium text-foreground">{t('invalid')}</p>
          <p>{t('invalidHint')}</p>
        </div>
      )}

      {state.kind === 'rateLimited' && (
        <div className="space-y-3 rounded-lg border border-border bg-card p-6" data-testid="client-portal-rate-limited">
          <ErrorText>{t('rateLimited')}</ErrorText>
          {onRetry && (
            <Button variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {state.kind === 'error' && (
        <div className="space-y-3 rounded-lg border border-border bg-card p-6" data-testid="client-portal-error">
          <ErrorText>{t('error')}</ErrorText>
          {onRetry && (
            <Button variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {view && view.requiresEmailOtp && (
        <Card data-testid="client-portal-otp-required">
          <CardHeader>
            <p className="text-xs font-medium text-muted-foreground">
              {t('sharedBy', { org: view.brand?.name ?? view.org })}
            </p>
            <CardTitle className="text-lg">{t('otpRequiredTitle')}</CardTitle>
            <CardDescription>{t('otpRequiredHint')}</CardDescription>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {t('expiresOn', { date: formatDay(view.expiresAt) })}
          </CardContent>
        </Card>
      )}

      {openView && (
        <article className="space-y-6" aria-labelledby="client-portal-title">
          <header className="space-y-3 rounded-xl border border-border bg-card p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground" data-testid="client-portal-org">
                {t('sharedBy', { org: openView.brand?.name ?? openView.org })}
              </p>
              <Badge variant="outline" data-testid="client-portal-expiry">
                {t('expiresOn', { date: formatDay(openView.expiresAt) })}
              </Badge>
            </div>
            <h1 id="client-portal-title" className="break-words text-xl font-semibold text-foreground" data-testid="client-portal-label">
              {openView.portalLabel}
            </h1>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="secondary" data-testid="client-portal-progress">
                {t('progressSummary', { done: doneCount, total: openView.tasks.length })}
              </Badge>
              <span>{t('readOnlyHint')}</span>
            </div>
          </header>

          {openView.tasks.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyBody')} />
          ) : (
            <section className="space-y-5" aria-label={t('deliverablesSection')}>
              {grouped.map((group) => (
                <div key={group.status} className="space-y-2.5" data-testid={`portal-status-group-${group.status}`}>
                  <div className="flex items-center justify-between gap-2">
                    {/* Capitals kept: the task status names are one or two words; the guard test watches the group (#6147). */}
                    <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {tStatus(group.status)}
                    </h2>
                    <Badge variant="outline">{group.items.length}</Badge>
                  </div>
                  <div className="space-y-2.5">
                    {group.items.map((item) => (
                      <Card key={item.id} data-testid={`portal-task-card-${item.id}`}>
                        <CardContent className="space-y-2 p-4">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <h3 className="break-words text-sm font-medium text-foreground">{item.title}</h3>
                            <Badge variant={statusBadgeVariant(item.status)}>{tStatus(item.status)}</Badge>
                          </div>
                          {item.summary && (
                            <p className="break-words whitespace-pre-line text-sm text-muted-foreground">
                              {item.summary}
                            </p>
                          )}
                          {openView.showDueDate && item.due && (
                            <p className="text-xs text-muted-foreground" data-testid={`portal-task-due-${item.id}`}>
                              {t('dueOn', { date: formatDay(item.due) })}
                            </p>
                          )}
                        </CardContent>
                      </Card>
                    ))}
                  </div>
                </div>
              ))}
            </section>
          )}
        </article>
      )}
    </main>
  );
}

export function PublicPortalPage({ token }: { token: string }) {
  useEffect(() => addNoindexMeta(document), []);

  const query = useQuery({
    queryKey: ['projects.portal.public.view', token],
    queryFn: () => loadProjectPortalView(token),
    enabled: token.trim().length > 0,
    retry: false,
    staleTime: 30_000,
  });

  let state: PublicPortalState;
  if (token.trim().length === 0) {
    state = { kind: 'invalid' };
  } else if (query.isPending) {
    state = { kind: 'loading' };
  } else if (query.isError) {
    state = { kind: 'error' };
  } else if (query.data.kind === 'invalid') {
    state = { kind: 'invalid' };
  } else if (query.data.kind === 'rateLimited') {
    state = { kind: 'rateLimited' };
  } else {
    state = { kind: 'ok', view: query.data.view };
  }

  return <PublicPortalView state={state} onRetry={() => void query.refetch()} />;
}
