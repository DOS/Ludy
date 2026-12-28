// SPDX-License-Identifier: AGPL-3.0-only
// Read-only Dry-Run preview panel showing matched records and planned R0/R1 auto-run vs R2/R3 proposal steps (#13542, Refs #13365).
import { useTranslations } from 'use-intl';
import type { FlowDryRunResult, FlowStep } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { FLOW_ACTION_CATALOG, DRY_RUN_SUPPORTED_TRIGGERS, flowI18nKey, formatSummaryEntries } from './flow-catalog.ts';

export function FlowDryRunPanel({
  result,
  steps,
}: {
  result: FlowDryRunResult;
  steps: readonly FlowStep[];
}) {
  const t = useTranslations('aiFlowsPage');
  const autoSteps = steps.filter((s) => FLOW_ACTION_CATALOG[s.actionType]?.mode === 'auto');
  const aiSteps = steps.filter((s) => FLOW_ACTION_CATALOG[s.actionType]?.mode === 'ai');
  const proposalSteps = steps.filter((s) => FLOW_ACTION_CATALOG[s.actionType]?.mode === 'proposal');

  return (
    <div className="space-y-4" data-testid="flow-dry-run-panel">
      <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
        {t('dryRun.readOnlyBanner')}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Card padding="sm" className="space-y-1">
          <p className="text-xs text-muted-foreground">{t('dryRun.checkedLabel')}</p>
          <p className="text-lg font-semibold text-foreground tabular-nums" data-testid="dry-run-checked">
            {result.checked}
          </p>
        </Card>
        <Card padding="sm" className="space-y-1">
          <p className="text-xs text-muted-foreground">{t('dryRun.matchedLabel')}</p>
          <p className="text-lg font-semibold text-foreground tabular-nums" data-testid="dry-run-matched">
            {result.matched}
          </p>
        </Card>
      </div>

      <div className="space-y-2">
        <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {t('dryRun.plannedStepsTitle')}
        </h3>
        <div className="space-y-2">
          {autoSteps.length > 0 && (
            <div className="rounded-lg border border-border bg-card p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="success">{t('guardrails.autoRunShort')}</Badge>
                <span className="text-xs text-muted-foreground">
                  {t('dryRun.autoStepsCount', { count: autoSteps.length })}
                </span>
              </div>
              <ul className="mt-2 space-y-1 text-xs text-foreground">
                {autoSteps.map((step) => (
                  <li key={step.id} className="break-words">
                    {t(`actions.${flowI18nKey(step.actionType)}` as never)}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {aiSteps.length > 0 && (
            <div className="rounded-lg border border-border bg-card p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="brand">{t('guardrails.aiMeteredShort')}</Badge>
                <span className="text-xs text-muted-foreground">
                  {t('dryRun.aiStepsCount', { count: aiSteps.length })}
                </span>
              </div>
              <ul className="mt-2 space-y-1 text-xs text-foreground">
                {aiSteps.map((step) => (
                  <li key={step.id} className="break-words">
                    {t(`actions.${flowI18nKey(step.actionType)}` as never)}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {proposalSteps.length > 0 && (
            <div className="rounded-lg border border-border bg-card p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="proposal">{t('guardrails.proposalOnlyShort')}</Badge>
                <span className="text-xs text-muted-foreground">
                  {t('dryRun.proposalStepsCount', { count: proposalSteps.length })}
                </span>
              </div>
              <ul className="mt-2 space-y-1.5 text-xs text-foreground">
                {proposalSteps.map((step) => {
                  const meta = FLOW_ACTION_CATALOG[step.actionType];
                  return (
                    <li key={step.id} className="flex flex-wrap items-center gap-1.5 break-words">
                      <span>{t(`actions.${flowI18nKey(step.actionType)}` as never)}</span>
                      <Badge variant="outline">
                        {meta?.batchEligible ? t('guardrails.batchEligible') : t('guardrails.singleApprovalOnly')}
                      </Badge>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      </div>

      <div className="space-y-2">
        <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {t('dryRun.samplesTitle')}
        </h3>
        {result.samples.length === 0 ? (
          <p className="rounded-lg border border-border bg-card p-3 text-xs text-muted-foreground" data-testid="dry-run-empty-samples">
            {DRY_RUN_SUPPORTED_TRIGGERS.has(result.triggerEvent)
              ? t('dryRun.noSamples')
              : t('dryRun.previewUnsupported')}
          </p>
        ) : (
          <ul className="space-y-2">
            {result.samples.map((sample) => {
              const entries = formatSummaryEntries(sample.summary);
              return (
                <li
                  key={sample.recordId}
                  className="rounded-lg border border-border bg-card p-3 text-xs"
                  data-testid="dry-run-sample-row"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-muted-foreground">{sample.recordId.slice(0, 8)}</span>
                    <Badge variant={sample.matched ? 'success' : 'secondary'}>
                      {sample.matched ? t('dryRun.sampleMatched') : t('dryRun.sampleSkipped')}
                    </Badge>
                  </div>
                  {entries.length > 0 && (
                    <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
                      {entries.map((entry) => (
                        <div key={entry.key} className="flex items-center gap-1">
                          <dt className="font-medium text-foreground">{entry.key}:</dt>
                          <dd className="break-all">{entry.value}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
