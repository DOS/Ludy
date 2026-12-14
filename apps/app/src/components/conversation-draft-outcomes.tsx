// SPDX-License-Identifier: AGPL-3.0-only
// Compact SME summary panel for human-approved AI reply-draft value (#7951): coverage, coarse edit bands,
// discard and retry rates, active vs elapsed handling time compared against comparable manual replies by
// channel and intent, and org AI draft cost context (owners/admins only). Works cleanly when AI is off.
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import {
  CONVERSATION_DRAFT_OUTCOMES_WINDOWS,
  type ConversationDraftOutcomesWindow,
  type DraftOutcomeGroupRow,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { splitDurationMs } from '../lib/reply-timing.ts';
import { providerName } from '../lib/social.ts';
import { CardSkeleton, DataTable, Empty, ErrorText, TableSkeleton } from './ui.tsx';

function StatBox({ label, note, children }: { label: string; note?: string | undefined; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-subtle-foreground">{label}</dt>
      <dd className="mt-1 text-lg font-semibold tracking-tight text-foreground tabular-nums [overflow-wrap:anywhere]">{children}</dd>
      {note && <dd className="mt-0.5 text-xs text-subtle-foreground">{note}</dd>}
    </div>
  );
}

function channelLabel(provider: string, emailLabel: string): string {
  if (provider === 'email') return emailLabel;
  return providerName(provider);
}

export function ConversationDraftOutcomesPanel({ initialBreakdown = 'channel' }: { initialBreakdown?: 'channel' | 'intent' } = {}) {
  const t = useTranslations('reports.conversations.draftOutcomes');
  const ti = useTranslations('conversations.intent.label');
  const f = useFormat();
  const [days, setDays] = useState<ConversationDraftOutcomesWindow>(30);
  const [provider, setProvider] = useState<string>('');
  const [breakdown, setBreakdown] = useState<'channel' | 'intent'>(initialBreakdown);

  const input = { days, ...(provider !== '' ? { provider } : {}) };
  const query = useQuery(orpc.conversations.draftOutcomes.queryOptions({ input }));
  const data = query.data;

  const formatDuration = (ms: number | null): string => {
    if (ms === null) return t('dash');
    const d = splitDurationMs(ms);
    if (d.unit === 'seconds') return t('duration.seconds', { seconds: f.number(d.seconds) });
    if (d.unit === 'minutes') return t('duration.minutes', { minutes: f.number(d.minutes) });
    return t('duration.minutesSeconds', { minutes: f.number(d.minutes), seconds: f.number(d.seconds) });
  };

  const formatPct = (pct: number | null): string => (pct === null ? t('dash') : `${f.decimal(pct.toFixed(1), 1)}%`);

  const intentLabel = (key: string): string => {
    if (key === 'unclassified') return t('unclassifiedIntent');
    if (key === 'question' || key === 'order_or_price' || key === 'complaint' || key === 'invoice_request' || key === 'spam') {
      return ti(key);
    }
    return key;
  };

  const hasActivity = data !== undefined && (data.totals.totalReplies > 0 || data.drafts.written > 0 || data.drafts.systemNone > 0);
  const rows: readonly DraftOutcomeGroupRow[] = data ? (breakdown === 'channel' ? data.byChannel : data.byIntent) : [];
  const providerOptions = data
    ? provider !== '' && !data.availableProviders.includes(provider)
      ? [provider, ...data.availableProviders]
      : data.availableProviders
    : [];

  return (
    <section aria-label={t('title')} data-testid="draft-outcomes-panel" className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="text-xs text-subtle-foreground">{t('hint')}</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label htmlFor="draft-outcomes-period" className="mb-1 block text-xs text-subtle-foreground">
              {t('periodLabel')}
            </label>
            <NativeSelect
              id="draft-outcomes-period"
              className={cn('min-w-32', TOUCH_BUTTON)}
              value={String(days)}
              data-testid="draft-outcomes-period"
              onChange={(e) => setDays(Number(e.target.value) as ConversationDraftOutcomesWindow)}
            >
              {CONVERSATION_DRAFT_OUTCOMES_WINDOWS.map((w) => (
                <option key={w} value={String(w)}>
                  {t(`periods.${w}`)}
                </option>
              ))}
            </NativeSelect>
          </div>
          {providerOptions.length > 0 && (
            <div>
              <label htmlFor="draft-outcomes-channel" className="mb-1 block text-xs text-subtle-foreground">
                {t('channelLabel')}
              </label>
              <NativeSelect
                id="draft-outcomes-channel"
                className={cn('min-w-36', TOUCH_BUTTON)}
                value={provider}
                data-testid="draft-outcomes-channel"
                onChange={(e) => setProvider(e.target.value)}
              >
                <option value="">{t('allChannels')}</option>
                {providerOptions.map((p) => (
                  <option key={p} value={p}>
                    {channelLabel(p, t('emailChannel'))}
                  </option>
                ))}
              </NativeSelect>
            </div>
          )}
        </div>
      </div>

      {query.error ? (
        <ErrorText>{errorMessage(query.error)}</ErrorText>
      ) : !data ? (
        <div className="space-y-3">
          <CardSkeleton />
          <TableSkeleton columns={6} rows={2} />
        </div>
      ) : !hasActivity ? (
        <Empty title={t('empty')} hint={t('emptyHint')} />
      ) : (
        <div className="space-y-3">
          <Card className="block space-y-4 p-4">
            <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              <StatBox
                label={t('coverageLabel')}
                note={t('coverageDenominator', {
                  ai: f.number(data.totals.aiAssistedReplies),
                  total: f.number(data.totals.totalReplies),
                })}
              >
                {formatPct(data.totals.coveragePct)}
              </StatBox>
              <StatBox
                label={t('useRateLabel')}
                note={t('useRateDenominator', {
                  used: f.number(data.drafts.used),
                  decided: f.number(data.drafts.decided),
                })}
              >
                {formatPct(data.drafts.useRatePct)}
              </StatBox>
              <StatBox
                label={t('activeDeltaLabel')}
                note={
                  data.timing.comparable
                    ? t('timingCompareNote', {
                        ai: formatDuration(data.timing.aiAssisted.medianActiveMs),
                        manual: formatDuration(data.timing.manual.medianActiveMs),
                      })
                    : t('lowSampleNote', { min: f.number(data.meta.minSampleSize) })
                }
              >
                {data.timing.comparable && data.timing.netActiveDeltaMs !== null ? (
                  <span data-testid="draft-outcomes-delta">
                    {data.timing.netActiveDeltaMs >= 0
                      ? t('deltaFaster', {
                          duration: formatDuration(data.timing.netActiveDeltaMs),
                          pct: formatPct(data.timing.netActiveSavedPct),
                        })
                      : t('deltaSlower', {
                          duration: formatDuration(Math.abs(data.timing.netActiveDeltaMs)),
                          pct: formatPct(data.timing.netActiveSavedPct !== null ? Math.abs(data.timing.netActiveSavedPct) : null),
                        })}
                  </span>
                ) : (
                  <Badge variant="outline" data-testid="draft-outcomes-low-sample">
                    {t('lowSampleBadge')}
                  </Badge>
                )}
              </StatBox>
              {data.aiCost.costVisible && data.aiCost.totalCost !== null ? (
                <StatBox
                  label={t('aiCostLabel')}
                  note={
                    data.aiCost.costPerUsedDraft !== null
                      ? t('aiCostPerDraft', { perDraft: f.aiAmount(data.aiCost.costPerUsedDraft) })
                      : t('aiCostCalls', { calls: f.number(data.aiCost.calls ?? 0) })
                  }
                >
                  {f.aiAmount(data.aiCost.totalCost)}
                </StatBox>
              ) : (
                <StatBox
                  label={t('retryRateLabel')}
                  note={t('retryCount', {
                    retried: f.number(data.drafts.retried),
                    written: f.number(data.drafts.written),
                  })}
                >
                  {formatPct(data.drafts.retryRatePct)}
                </StatBox>
              )}
            </dl>

            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3 text-xs" data-testid="draft-outcomes-bands">
              <span className="font-medium text-foreground">{t('bandsLabel')}</span>
              <Badge variant="outline">{t('bandUnchanged', { count: f.number(data.drafts.unchanged) })}</Badge>
              <Badge variant="outline">{t('bandMinorEdit', { count: f.number(data.drafts.minorEdit) })}</Badge>
              <Badge variant="outline">{t('bandMajorEdit', { count: f.number(data.drafts.majorEdit) })}</Badge>
              <Badge variant="outline">
                {t('bandDiscarded', { count: f.number(data.drafts.discardedDismissed + data.drafts.discardedManualReply) })}
              </Badge>
              <Badge variant="outline">{t('bandRetried', { count: f.number(data.drafts.retried) })}</Badge>
              {data.drafts.stale > 0 && <Badge variant="outline">{t('bandStale', { count: f.number(data.drafts.stale) })}</Badge>}
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-subtle-foreground tabular-nums">
              <span>
                {t('timingBreakdown', {
                  aiActive: formatDuration(data.timing.aiAssisted.medianActiveMs),
                  aiElapsed: formatDuration(data.timing.aiAssisted.medianElapsedMs),
                  aiCount: f.number(data.timing.aiAssisted.count),
                })}
              </span>
              <span>
                {t('manualBreakdown', {
                  manualActive: formatDuration(data.timing.manual.medianActiveMs),
                  manualElapsed: formatDuration(data.timing.manual.medianElapsedMs),
                  manualCount: f.number(data.timing.manual.count),
                })}
              </span>
            </div>
          </Card>

          {rows.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-medium text-muted-foreground">
                  {t(breakdown === 'channel' ? 'byChannelHeading' : 'byIntentHeading')}
                </p>
                {(data.byIntent.length > 1 || breakdown === 'intent') && (
                  <div className="inline-flex rounded-md border border-border p-0.5" role="group" aria-label={t('groupByLabel')}>
                    <button
                      type="button"
                      className={cn(
                        'rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        TOUCH_BUTTON,
                        breakdown === 'channel' ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground',
                      )}
                      aria-pressed={breakdown === 'channel'}
                      data-testid="draft-outcomes-group-channel"
                      onClick={() => setBreakdown('channel')}
                    >
                      {t('groupChannel')}
                    </button>
                    <button
                      type="button"
                      className={cn(
                        'rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        TOUCH_BUTTON,
                        breakdown === 'intent' ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground',
                      )}
                      aria-pressed={breakdown === 'intent'}
                      data-testid="draft-outcomes-group-intent"
                      onClick={() => setBreakdown('intent')}
                    >
                      {t('groupIntent')}
                    </button>
                  </div>
                )}
              </div>
              <DataTable
                head={[
                  t(breakdown === 'channel' ? 'colChannel' : 'colIntent'),
                  t('colReplies'),
                  t('colUseRate'),
                  t('colRetryRate'),
                  t('colAiActive'),
                  t('colManualActive'),
                ]}
                numeric={[1, 2, 3, 4, 5]}
              >
                {rows.map((row) => (
                  <TableRow key={row.key} data-testid="draft-outcomes-row">
                    <TableCell className="text-sm">
                      {breakdown === 'channel' ? channelLabel(row.key, t('emailChannel')) : intentLabel(row.key)}
                    </TableCell>
                    <TableCell className="text-right text-sm tabular-nums">
                      {t('ratioCell', {
                        part: f.number(row.aiAssistedReplies),
                        total: f.number(row.totalReplies),
                      })}
                    </TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{formatPct(row.useRatePct)}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{formatPct(row.retryRatePct)}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">
                      {formatDuration(row.comparison.aiAssisted.medianActiveMs)}
                    </TableCell>
                    <TableCell className="text-right text-sm tabular-nums">
                      {formatDuration(row.comparison.manual.medianActiveMs)}
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
            </div>
          )}

          <p className="text-xs text-subtle-foreground" data-testid="draft-outcomes-caveat">
            {t('caveatDetails', { min: f.number(data.meta.minSampleSize) })}
          </p>
        </div>
      )}
    </section>
  );
}
