// SPDX-License-Identifier: AGPL-3.0-only
// Tax/GL & MoM/YoY Variance Explanation Memo Card (Wave 39-3, Refs #13831).
// Displays deterministic decimal-string variance items with materiality bands, missing-source
// notices, honest #13707 empty-org `no_data` state, optional metered AI prose summary with
// deterministic fallback badge (<CoworkerAttribution>, ZERO "Hoi Ly"/"Ask Ly" chat buttons per
// DESIGN.md 1.1), responsive desktop table / mobile stacked cards (375px safe), and copy action.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { VarianceMemoItemContract, VarianceMemoOut } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { orpc } from '../../lib/api.ts';
import { copyText } from '../../lib/document-request-link.ts';
import { formatMoney } from '../../lib/format.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { CardSkeleton, Empty, LoadError, MoneyText } from '../ui.tsx';

function materialityBadgeVariant(
  m: VarianceMemoItemContract['materiality'],
): 'destructive' | 'warning' | 'success' | 'secondary' | 'outline' {
  if (m === 'material') return 'destructive';
  if (m === 'zero_baseline' || m === 'moderate') return 'warning';
  if (m === 'aligned') return 'success';
  return 'secondary';
}

function aiStateBadgeKey(state: VarianceMemoOut['aiState']): 'ai.badgeUsed' | 'ai.badgeOff' | 'ai.badgeBusy' | 'ai.badgeBudget' | 'ai.badgeFailed' | 'ai.badgeFallback' {
  switch (state) {
    case 'used':
      return 'ai.badgeUsed';
    case 'off':
      return 'ai.badgeOff';
    case 'busy':
      return 'ai.badgeBusy';
    case 'budget':
      return 'ai.badgeBudget';
    case 'failed':
      return 'ai.badgeFailed';
    default:
      return 'ai.badgeFallback';
  }
}

export interface VarianceMemoCardContentProps {
  memo: VarianceMemoOut;
  copyStatus?: 'idle' | 'copied' | 'failed' | undefined;
  onCopy?: (() => void) | undefined;
  className?: string | undefined;
}

export function VarianceMemoCardContent({
  memo,
  copyStatus = 'idle',
  onCopy,
  className,
}: VarianceMemoCardContentProps) {
  const t = useTranslations('financeVarianceMemo');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const headingId = useId();
  const captionId = useId();
  const currency = memo.currency || 'VND';
  const fmt = (raw: string) => formatMoney(raw, locale, currency);
  const headline = locale === 'en' ? memo.headlineEn : memo.headlineVi;
  const summary = locale === 'en' ? memo.summaryEn : memo.summaryVi;
  const aiUsed = memo.aiState === 'used' && !memo.aiFallback && Boolean(memo.aiProse);

  return (
    <article
      aria-labelledby={headingId}
      className={cn('min-w-0', className)}
      data-testid="variance-memo-card"
    >
      <Card padding="md" className="min-w-0 space-y-4 sm:p-5">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id={headingId} className="text-base font-semibold text-foreground">
                {t('title')}
              </h3>
              <Badge variant={memo.hasData ? 'outline' : 'secondary'}>
                {memo.period}
              </Badge>
              {!memo.hasData && (
                <Badge variant="secondary" data-testid="variance-memo-nodata-badge">
                  {t('status.noData')}
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
          </div>
          {memo.hasData && onCopy && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={onCopy}
              data-testid="variance-memo-copy-btn"
            >
              {copyStatus === 'copied'
                ? t('copy.copied')
                : copyStatus === 'failed'
                  ? t('copy.failed')
                  : t('copy.button')}
            </Button>
          )}
        </header>

        <div role="status" aria-live="polite" className="sr-only">
          {copyStatus === 'copied'
            ? t('copy.copied')
            : copyStatus === 'failed'
              ? t('copy.failed')
              : ''}
        </div>

        {!memo.hasData ? (
          <div data-testid="variance-memo-empty">
            <Empty title={headline} hint={summary} />
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge variant={memo.counts.material > 0 ? 'destructive' : 'secondary'} className="tabular-nums">
                {t('counts.material', { count: String(memo.counts.material) })}
              </Badge>
              <Badge variant={memo.counts.moderate > 0 ? 'warning' : 'secondary'} className="tabular-nums">
                {t('counts.moderate', { count: String(memo.counts.moderate) })}
              </Badge>
              <Badge variant="success" className="tabular-nums">
                {t('counts.aligned', { count: String(memo.counts.aligned) })}
              </Badge>
              {memo.counts.zeroBaseline > 0 && (
                <Badge variant="warning" className="tabular-nums">
                  {t('counts.zeroBaseline', { count: String(memo.counts.zeroBaseline) })}
                </Badge>
              )}
              {memo.counts.missingSource > 0 && (
                <Badge variant="outline" className="tabular-nums">
                  {t('counts.missingSource', { count: String(memo.counts.missingSource) })}
                </Badge>
              )}
            </div>

            <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3">
              <p className="text-sm font-medium text-foreground">{headline}</p>
              <p className="text-xs leading-relaxed text-muted-foreground">{summary}</p>
            </div>

            {memo.aiProse && (
              <ProposalSurface as="section" proposed={aiUsed} data-testid="variance-memo-ai-surface">
                <CoworkerAttribution
                  coworker="finance"
                  title={t('ai.title')}
                  titleAs="p"
                  badgeLabel={t(aiStateBadgeKey(memo.aiState))}
                  badgeVariant={aiUsed ? 'proposal' : 'secondary'}
                  source={aiUsed ? t('ai.sourceAi') : t('ai.sourceRule')}
                  tag={aiUsed ? 'ai' : 'rule'}
                />
                <p className="mt-2 break-words text-xs leading-relaxed text-foreground">
                  {memo.aiProse}
                </p>
              </ProposalSurface>
            )}

            {/* Desktop semantic table */}
            <div
              role="region"
              tabIndex={0}
              aria-labelledby={captionId}
              className="hidden max-w-full overflow-x-auto rounded-lg border border-border bg-card focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:block"
              data-testid="variance-memo-desktop-table"
            >
              <Table>
                <TableCaption id={captionId} className="sr-only">
                  {t('table.caption', { period: memo.period })}
                </TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{t('table.item')}</TableHead>
                    <TableHead scope="col" className="text-right">{t('table.baseline')}</TableHead>
                    <TableHead scope="col" className="text-right">{t('table.current')}</TableHead>
                    <TableHead scope="col" className="text-right">{t('table.delta')}</TableHead>
                    <TableHead scope="col">{t('table.status')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {memo.items.map((item) => (
                    <TableRow key={item.id} data-testid={`variance-memo-row-${item.id}`}>
                      <TableHead scope="row" className="font-normal">
                        <div className="space-y-0.5">
                          <p className="text-sm font-medium text-foreground">
                            {locale === 'en' ? item.labelEn : item.labelVi}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {locale === 'en' ? item.noteEn : item.noteVi}
                          </p>
                        </div>
                      </TableHead>
                      <TableCell className="text-right tabular-nums">
                        {item.taxOrBaselineAmount !== null ? (
                          <MoneyText className="text-xs text-muted-foreground">
                            {fmt(item.taxOrBaselineAmount)}
                          </MoneyText>
                        ) : (
                          <span className="text-xs text-muted-foreground">{t('missing')}</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {item.glOrCurrentAmount !== null ? (
                          <MoneyText className="text-xs font-medium text-foreground">
                            {fmt(item.glOrCurrentAmount)}
                          </MoneyText>
                        ) : (
                          <span className="text-xs text-muted-foreground">{t('missing')}</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {item.deltaAmount !== null ? (
                          <div className="flex flex-col items-end">
                            <MoneyText className="text-xs font-medium text-foreground">
                              {item.deltaAmount.startsWith('-') || item.deltaAmount === '0'
                                ? fmt(item.deltaAmount)
                                : `+${fmt(item.deltaAmount)}`}
                            </MoneyText>
                            {item.deltaPct !== null && (
                              <span className="text-xs text-muted-foreground tabular-nums">
                                {item.deltaPct.startsWith('-') || item.deltaPct === '0'
                                  ? `${item.deltaPct}%`
                                  : `+${item.deltaPct}%`}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">{t('missing')}</span>
                        )}
                      </TableCell>
                      <TableCell>
                        <Badge variant={materialityBadgeVariant(item.materiality)}>
                          {t(`materiality.${item.materiality}`)}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            {/* Mobile stacked cards (375px safe, zero horizontal overflow) */}
            <ul className="space-y-2.5 md:hidden" data-testid="variance-memo-mobile-cards">
              {memo.items.map((item) => (
                <li key={item.id}>
                  <Card className="space-y-2 p-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <p className="min-w-0 flex-1 break-words text-sm font-medium text-foreground">
                        {locale === 'en' ? item.labelEn : item.labelVi}
                      </p>
                      <Badge variant={materialityBadgeVariant(item.materiality)}>
                        {t(`materiality.${item.materiality}`)}
                      </Badge>
                    </div>
                    <dl className="grid grid-cols-2 gap-2 text-xs">
                      <div className="rounded bg-muted/40 p-2">
                        <dt className="text-muted-foreground">{t('table.baseline')}</dt>
                        <dd className="mt-0.5 font-medium tabular-nums text-foreground">
                          {item.taxOrBaselineAmount !== null ? (
                            <MoneyText>{fmt(item.taxOrBaselineAmount)}</MoneyText>
                          ) : (
                            t('missing')
                          )}
                        </dd>
                      </div>
                      <div className="rounded bg-muted/40 p-2">
                        <dt className="text-muted-foreground">{t('table.current')}</dt>
                        <dd className="mt-0.5 font-medium tabular-nums text-foreground">
                          {item.glOrCurrentAmount !== null ? (
                            <MoneyText>{fmt(item.glOrCurrentAmount)}</MoneyText>
                          ) : (
                            t('missing')
                          )}
                        </dd>
                      </div>
                      <div className="col-span-2 rounded bg-muted/40 p-2">
                        <dt className="text-muted-foreground">{t('table.delta')}</dt>
                        <dd className="mt-0.5 flex flex-wrap items-baseline gap-1 font-medium tabular-nums text-foreground">
                          {item.deltaAmount !== null ? (
                            <>
                              <MoneyText>
                                {item.deltaAmount.startsWith('-') || item.deltaAmount === '0'
                                  ? fmt(item.deltaAmount)
                                  : `+${fmt(item.deltaAmount)}`}
                              </MoneyText>
                              {item.deltaPct !== null && (
                                <span className="text-xs text-muted-foreground tabular-nums">
                                  ({item.deltaPct.startsWith('-') || item.deltaPct === '0'
                                    ? `${item.deltaPct}%`
                                    : `+${item.deltaPct}%`})
                                </span>
                              )}
                            </>
                          ) : (
                            t('missing')
                          )}
                        </dd>
                      </div>
                    </dl>
                    <p className="break-words text-xs text-muted-foreground">
                      {locale === 'en' ? item.noteEn : item.noteVi}
                    </p>
                  </Card>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>
    </article>
  );
}

export function VarianceMemoCard({
  period,
  legalEntityId,
  enabled = true,
  className,
}: {
  period: string;
  legalEntityId?: string | undefined;
  enabled?: boolean;
  className?: string;
}) {
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const query = useQuery<VarianceMemoOut>({
    ...orpc.financeCloseIntelligence.varianceMemo.queryOptions({
      input: {
        period,
        ...(legalEntityId ? { legalEntityId } : {}),
        includeAiDraft: true,
        lang: locale,
      },
    }),
    enabled,
  });

  if (query.isError) {
    return (
      <LoadError
        error={query.error}
        refetch={() => void query.refetch()}
        isFetching={query.isFetching}
      />
    );
  }

  if (!query.data) {
    return <CardSkeleton className={cn('min-h-40', className)} />;
  }

  const handleCopy = async () => {
    const text = locale === 'en' ? query.data.textEn : query.data.textVi;
    const ok = await copyText(text);
    setCopyStatus(ok ? 'copied' : 'failed');
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopyStatus('idle'), 2500);
  };

  return (
    <VarianceMemoCardContent
      memo={query.data}
      copyStatus={copyStatus}
      onCopy={() => void handleCopy()}
      {...(className !== undefined ? { className } : {})}
    />
  );
}
