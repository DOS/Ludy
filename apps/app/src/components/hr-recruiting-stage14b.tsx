// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 14B (#6972, S14-2): JD-CV criteria screening panel (`hr.recruiting.screenDraft`)
// with deterministic score %, matched/partial/missing criteria breakdown, transparent explanation,
// and Vietnam Law on AI 134/2025/QH15 human-decision notice (`tainted: true`, `autoRejected: false`).
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { HrCandidateScreenResult } from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { ErrorText } from './ui.tsx';
import { client, errorMessage } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';

function clampPctWidth(scorePct: string): number {
  const num = Number.parseFloat(scorePct);
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (num >= 100) return 100;
  return Math.round(num);
}

export function CandidateScreenPanel({
  candidateId,
  candidateVersion,
  initialResult,
}: {
  candidateId: string;
  candidateVersion: string;
  initialResult?: HrCandidateScreenResult | null;
}) {
  const t = useTranslations('hrRecruiting.stage14b');
  const tLy = useTranslations('hrRecruiting.ly');
  const tRecruit = useTranslations('hrRecruiting');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [includeNotes, setIncludeNotes] = useState(false);
  const [result, setResult] = useState<HrCandidateScreenResult | null>(initialResult ?? null);
  const [lastKey, setLastKey] = useState(`${candidateId}:${candidateVersion}`);

  const currentKey = `${candidateId}:${candidateVersion}`;
  const promptKey = `${currentKey}:${locale}:${includeNotes ? 'notes' : 'no-notes'}`;
  const requestSeqRef = useRef(0);

  useEffect(() => {
    if (lastKey !== currentKey) {
      requestSeqRef.current += 1;
      setLastKey(currentKey);
      setResult(initialResult ?? null);
    }
  }, [currentKey, lastKey, initialResult]);

  const run = useMutation({
    mutationFn: (vars: { requestedKey: string; requestId: number; sendNotes: boolean; startedOrg: string | null }) =>
      client.hr.recruiting.screenDraft({
        candidateId,
        lang: locale,
        includeNotes: vars.sendNotes,
      }),
    onSuccess: (data, vars) => {
      if (vars.startedOrg !== getCurrentOrg()) return;
      if (vars.requestedKey !== promptKey || vars.requestId !== requestSeqRef.current) {
        return;
      }
      setResult(data);
      toast(tRecruit('toast.screenReady'), 'success');
    },
    onError: (err, vars) => {
      if (vars.startedOrg !== getCurrentOrg()) return;
      if (vars.requestedKey !== promptKey || vars.requestId !== requestSeqRef.current) {
        return;
      }
      toast(tRecruit('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const barPct = result ? clampPctWidth(result.scorePct) : 0;

  return (
    <section className="mt-4 border-t pt-4" data-testid="hr-candidate-screen-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
            <Badge variant="proposal">{t('taintedBadge')}</Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="min-h-11"
          loading={run.isPending}
          onClick={() =>
            run.mutate({
              requestedKey: promptKey,
              requestId: (requestSeqRef.current += 1),
              sendNotes: includeNotes,
              startedOrg: getCurrentOrg(),
            })
          }
          data-testid="hr-candidate-screen-run"
        >
          {run.isPending ? t('running') : t('run')}
        </Button>
      </div>

      <label className="mt-2 flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
        <Checkbox
          checked={includeNotes}
          onCheckedChange={(checked) => {
            requestSeqRef.current += 1;
            setIncludeNotes(Boolean(checked));
          }}
          data-testid="hr-candidate-screen-include-notes"
        />
        <span>{t('includeNotes')}</span>
      </label>

      {run.error && <ErrorText>{errorMessage(run.error)}</ErrorText>}

      {result && (
        <div className="mt-3 space-y-3 rounded-md bg-muted/30 p-3" data-testid="hr-candidate-screen-result">
          <Alert data-testid="hr-candidate-screen-human-notice">
            {t('humanNotice')}
          </Alert>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground">{t('scoreLabel')}</span>
              <span className="font-semibold tabular-nums text-foreground" data-testid="hr-candidate-screen-score">
                {result.scorePct}%
              </span>
            </div>
            <div
              className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-valuenow={barPct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={t('scoreLabel')}
            >
              <div className="h-full bg-primary transition-all" style={{ width: `${barPct}%` }} />
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>
                {t('experienceLabel')}: {t(`experienceStatus.${result.experienceStatus}`)}
              </span>
              <span>·</span>
              <span>{tLy(`wageComparisons.${result.wageComparison}`)}</span>
            </div>
          </div>

          <div className="space-y-1">
            <p className="text-xs font-medium text-foreground">{t('explanationTitle')}</p>
            <p className="text-sm text-foreground" data-testid="hr-candidate-screen-summary">
              {result.summary}
            </p>
            <p className="text-xs text-muted-foreground" data-testid="hr-candidate-screen-explanation">
              {result.explanation}
            </p>
          </div>

          {result.criteria.length > 0 && (
            <div className="space-y-2" data-testid="hr-candidate-screen-criteria">
              <p className="text-xs font-medium text-foreground">{t('criteriaTitle')}</p>
              <div className="flex flex-wrap gap-1.5">
                {result.criteria.map((item) => (
                  <Badge
                    key={`${item.criterion}-${item.status}`}
                    variant={item.status === 'matched' ? 'default' : item.status === 'partial' ? 'secondary' : 'outline'}
                    data-testid={
                      item.status === 'matched'
                        ? 'hr-candidate-screen-matched'
                        : item.status === 'missing'
                          ? 'hr-candidate-screen-missing'
                          : 'hr-candidate-screen-partial'
                    }
                  >
                    {item.criterion}: {t(`status.${item.status}`)}
                  </Badge>
                ))}
              </div>
              <ul className="space-y-1 text-xs text-muted-foreground">
                {result.criteria.map((item) => (
                  <li key={`ev-${item.criterion}`}>
                    <span className="font-medium text-foreground">{item.criterion}</span>: {item.evidence}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {result.interviewFocusPrompts.length > 0 && (
            <div className="space-y-1">
              <p className="text-xs font-medium text-foreground">{t('promptsTitle')}</p>
              <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                {result.interviewFocusPrompts.map((prompt) => (
                  <li key={prompt}>{prompt}</li>
                ))}
              </ul>
            </div>
          )}

          <p className="text-xs text-muted-foreground" data-testid="hr-candidate-screen-ai-status">
            {t(`aiStatus.${result.ai.reason}`)}
          </p>
        </div>
      )}
    </section>
  );
}
