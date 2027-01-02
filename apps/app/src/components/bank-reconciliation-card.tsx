// SPDX-License-Identifier: AGPL-3.0-only
// How well bank reconciliation works (#14426): five figures over the lines imported in the last 30, 60 or 90 days, why
// open lines still need a person, and the one thing to fix first. Each definition sits behind its (i). Read only, and no
// model is called: the figures are the same with AI off.
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { BANK_LOOK_WHY, type BankReconciliationBrief, type BankReconciliationSummary } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { useChosenEntity } from './entity-switcher.tsx';
import { InfoTip } from './info-tip.tsx';
import { LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';

const WINDOWS = [30, 60, 90] as const;
// The figures move with a day's work, not by the second, and reading them runs the matcher.
const STALE_MS = 5 * 60 * 1000;

function Figure({ id, label, info, value, sub }: { id: string; label: string; info: string; value: string; sub: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-border bg-muted/30 p-3">
      <dt className="flex items-start justify-between gap-1 text-xs font-medium text-subtle-foreground">
        <span className="min-w-0 break-words">{label}</span>
        <InfoTip label={label} className="-mr-2 -mt-2 md:-mr-1 md:-mt-1">
          {info}
        </InfoTip>
      </dt>
      <dd>
        <span data-testid={`bank-reconciliation-${id}`} className="block text-xl font-semibold tabular-nums text-foreground">
          {value}
        </span>
        <span className="mt-0.5 block text-xs text-subtle-foreground">{sub}</span>
      </dd>
    </div>
  );
}

// The words both the card and the brief in Vy's pack use.
function useFigureText() {
  const t = useTranslations('bank.reconciliation');
  const f = useFormat();
  return {
    pct: (value: number | null) => (value === null ? t('none') : `${f.number(value)}%`),
    duration: (seconds: number | null) => {
      if (seconds === null) return t('none');
      if (seconds < 3600) return t('minutes', { count: Math.ceil(seconds / 60) });
      const hours = Math.round(seconds / 3600);
      return hours < 48 ? t('hours', { count: hours }) : t('days', { count: Math.round(hours / 24) });
    },
  };
}

function LookReasons({ look, noCandidateCount }: Pick<BankReconciliationSummary, 'look' | 'noCandidateCount'>) {
  const t = useTranslations('bank.reconciliation');
  const reasons = [...BANK_LOOK_WHY.map((why) => [why, look[why]] as const), ['no_party', noCandidateCount] as const].filter(([, count]) => count > 0);
  if (reasons.length === 0) return null;
  return (
    <ul aria-label={t('lookLabel')} className="flex flex-wrap gap-1.5" data-testid="bank-reconciliation-look">
      {reasons.map(([why, count]) => (
        <li key={why}>
          <Badge variant="outline" className="h-auto whitespace-normal">
            {t(`look.${why}`, { count })}
          </Badge>
        </li>
      ))}
    </ul>
  );
}

function Figures({ data }: { data: BankReconciliationSummary }) {
  const t = useTranslations('bank.reconciliation');
  const f = useFormat();
  const text = useFigureText();
  const { aiCost, memo } = data;
  const byRules = t('ofLines', { count: data.zeroAiMatchedCount, total: data.reconciledCount });
  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-2 gap-2 lg:grid-cols-5">
        <Figure
          id="auto-match"
          label={t('autoMatch')}
          info={t('autoMatchInfo')}
          value={text.pct(data.autoMatchRatePct)}
          sub={t('ofLines', { count: data.cleanCount, total: data.openCount + data.reconciledCount })}
        />
        <Figure
          id="false-match"
          label={t('falseMatch')}
          info={t('falseMatchInfo')}
          value={text.pct(data.falseMatchRatePct)}
          sub={t('ofSuggestions', { count: data.overriddenCount + data.reversedCount + data.rejectedCount, total: data.suggestionDecidedCount })}
        />
        <Figure
          id="exception-time"
          label={t('exceptionTime')}
          info={t('exceptionTimeInfo')}
          value={text.duration(data.medianExceptionSeconds)}
          sub={t('handled', { count: data.exceptionsHandledCount })}
        />
        <Figure
          id="memo"
          label={t('memo')}
          info={t('memoInfo')}
          value={text.pct(memo.missingReferencePct)}
          sub={t('ofLines', { count: memo.missingReferenceCount, total: data.totalLines })}
        />
        <Figure
          id="zero-ai"
          label={t('zeroAi')}
          info={t('zeroAiInfo')}
          value={text.pct(data.zeroAiMatchRatePct)}
          sub={aiCost.visible && aiCost.perReconciledLine !== null ? `${byRules} · ${t('aiCost', { amount: f.aiAmount(aiCost.perReconciledLine) })}` : byRules}
        />
      </dl>
      <LookReasons look={data.look} noCandidateCount={data.noCandidateCount} />
      {memo.guidance ? (
        <p data-testid="bank-reconciliation-guidance" className="text-sm text-foreground">
          {t(`guidance.${memo.guidance}`)}
        </p>
      ) : null}
      {data.truncated ? <p className="text-xs text-subtle-foreground">{t('truncated', { count: data.totalLines })}</p> : null}
    </div>
  );
}

// The same figures in the pack of unmatched lines Vy hands over, in one line, with the reasons and what to fix first.
export function BankReconciliationBriefView({ brief }: { brief: BankReconciliationBrief }) {
  const t = useTranslations('bank.reconciliation');
  const text = useFigureText();
  if (brief.totalLines === 0) return null;
  return (
    <section data-testid="bank-reconciliation-brief" className="space-y-2">
      <p className="text-xs font-medium text-muted-foreground">{t('briefTitle', { days: brief.windowDays })}</p>
      <p className="text-sm text-foreground">
        {t('briefLine', {
          autoMatch: text.pct(brief.autoMatchRatePct),
          falseMatch: text.pct(brief.falseMatchRatePct),
          time: text.duration(brief.medianExceptionSeconds),
          memo: text.pct(brief.missingReferencePct),
        })}
      </p>
      <LookReasons look={brief.look} noCandidateCount={brief.noCandidateCount} />
      {brief.guidance ? <p className="text-sm text-foreground">{t(`guidance.${brief.guidance}`)}</p> : null}
      {brief.truncated ? <p className="text-xs text-subtle-foreground">{t('truncated', { count: brief.totalLines })}</p> : null}
    </section>
  );
}

export function BankReconciliationCard() {
  const t = useTranslations('bank.reconciliation');
  const entity = useChosenEntity();
  const [windowDays, setWindowDays] = useState<(typeof WINDOWS)[number]>(30);
  const summary = useQuery(
    orpc.bank.reconciliationSummary.queryOptions({
      input: { legalEntityId: entity.legalEntityId, windowDays },
      enabled: entity.ready,
      staleTime: STALE_MS,
    }),
  );
  const data = summary.data;

  let body: ReactNode;
  if (summary.isError) body = <LoadError error={summary.error} refetch={() => void summary.refetch()} />;
  else if (!data) body = <Skeleton className="h-24 w-full rounded-lg" />;
  else if (data.totalLines === 0) body = <p className="text-sm text-subtle-foreground">{t('empty', { days: windowDays })}</p>;
  else body = <Figures data={data} />;

  return (
    <Card data-testid="bank-reconciliation-card" className="mb-4">
      <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <CardTitle className="text-base">{t('title')}</CardTitle>
          {data && data.totalLines > 0 ? <Badge variant="secondary">{t('lines', { count: data.totalLines })}</Badge> : null}
        </div>
        <div role="group" aria-label={t('windowLabel')} className="flex items-center gap-1.5">
          {WINDOWS.map((days) => (
            <Button
              key={days}
              type="button"
              size="sm"
              variant={windowDays === days ? 'default' : 'outline'}
              aria-pressed={windowDays === days}
              className="min-h-11 min-w-11 px-3 md:min-h-9"
              onClick={() => setWindowDays(days)}
            >
              {t('window', { days })}
            </Button>
          ))}
        </div>
      </CardHeader>
      <CardContent>{body}</CardContent>
    </Card>
  );
}
