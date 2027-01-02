// SPDX-License-Identifier: AGPL-3.0-only
// Wave 41-2 Vy -> eSign non-confidential operational dispatch surface inside Vy Workspace v2 (#14017).
// Hard DESIGN.md 1.1 rule: Vy (gm) is the sole conversational interface. Zero separate eSign chat drawer
// and zero "Hoi ..." buttons. Strictly gated to whole-org owner/admin in UI and server-side.
import { useRef, useState, type FormEvent } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import {
  SIGN_VY_OPS_DISPATCH_KINDS,
  type SignVyOpsDispatchKind,
  type SignVyOpsDispatchResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { cn } from '@ludy/ui/lib/utils';
import { useLocaleSetting } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { ErrorText } from '../ui.tsx';

export interface VySignOpsDispatchPanelProps {
  orgId: string;
  slug: string;
  canManage: boolean;
}

const PACK_LINKS: Readonly<Record<SignVyOpsDispatchKind, '/$slug/sign/envelopes'>> = {
  renewal_and_expiry_pack: '/$slug/sign/envelopes',
  post_seal_handoff_pack: '/$slug/sign/envelopes',
  stuck_signers_and_installments_pack: '/$slug/sign/envelopes',
  obligations_and_milestones_pack: '/$slug/sign/envelopes',
  bulk_velocity_and_deposit_health_pack: '/$slug/sign/envelopes',
  dossier_readiness_and_playbook_pack: '/$slug/sign/envelopes',
  approvals_redlines_and_kyc_pack: '/$slug/sign/envelopes',
  ca_webhooks_and_turnaround_health_pack: '/$slug/sign/envelopes',
  vault_seal_and_scheduled_send_health_pack: '/$slug/sign/envelopes',
  api_keys_templates_and_messaging_health_pack: '/$slug/sign/envelopes',
};

function makeIdempotencyNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(36)}-${Math.floor(performance.now() * 1000).toString(36)}`;
}

export function VySignOpsDispatchPanel({ orgId, slug, canManage }: VySignOpsDispatchPanelProps) {
  const t = useTranslations('vyWorkspace.signOpsDispatch');
  const { locale } = useLocaleSetting();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';

  const [selectedKind, setSelectedKind] = useState<SignVyOpsDispatchKind>('renewal_and_expiry_pack');
  const [taskText, setTaskText] = useState('');
  const [stageTasks, setStageTasks] = useState(false);
  const [lastResult, setLastResult] = useState<SignVyOpsDispatchResult | null>(null);
  const pendingKeyRef = useRef<{ sig: string; key: string } | null>(null);

  const readiness = useQuery({
    ...orpc.sign.vyOps.readiness.queryOptions({ input: {} }),
    enabled: canManage && Boolean(orgId),
    retry: false,
  });

  const dispatchMutation = useMutation(
    orpc.sign.vyOps.dispatch.mutationOptions({
      onSuccess: (data) => {
        pendingKeyRef.current = null;
        setLastResult(data);
      },
    }),
  );

  if (!canManage) return null;

  const signUnavailable =
    readiness.isError || (readiness.data !== undefined && !readiness.data.appEnabled);

  const handleRunSelected = () => {
    const windowDays = selectedKind === 'dossier_readiness_and_playbook_pack' ? 90 : 30;
    const sig = `pack:${orgId}:${selectedKind}:${windowDays}:${stageTasks ? '1' : '0'}:${language}`;
    const idempotencyKey =
      pendingKeyRef.current?.sig === sig
        ? pendingKeyRef.current.key
        : `sign-vy-${makeIdempotencyNonce()}`;
    pendingKeyRef.current = { sig, key: idempotencyKey };
    dispatchMutation.mutate({
      kind: selectedKind,
      stageTasks,
      language,
      horizonDays: 30,
      windowDays,
      idempotencyKey,
    });
  };

  const handleRunPrompt = () => {
    const trimmed = taskText.trim();
    if (!trimmed) return;
    const sig = `prompt:${orgId}:${stageTasks ? '1' : '0'}:${language}:${trimmed}`;
    const idempotencyKey =
      pendingKeyRef.current?.sig === sig
        ? pendingKeyRef.current.key
        : `sign-vy-p-${makeIdempotencyNonce()}`;
    pendingKeyRef.current = { sig, key: idempotencyKey };
    // Omit windowDays and horizonDays so extracted natural-language values are preserved.
    dispatchMutation.mutate({
      taskText: trimmed,
      stageTasks,
      language,
      idempotencyKey,
    });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (taskText.trim().length > 0) {
      handleRunPrompt();
    } else {
      handleRunSelected();
    }
  };

  return (
    <section
      data-testid="vy-sign-ops-dispatch-panel"
      aria-labelledby="vy-sign-ops-dispatch-heading"
      className="space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h2
            id="vy-sign-ops-dispatch-heading"
            className="text-sm font-semibold text-foreground"
          >
            {t('heading')}
          </h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline">{t('nonConfidentialBadge')}</Badge>
          <Badge variant="secondary">{t('adminOnlyBadge')}</Badge>
        </div>
      </div>

      {readiness.isPending ? (
        <Card className="p-3.5 text-xs text-muted-foreground" aria-busy="true">
          {t('loadingReadiness')}
        </Card>
      ) : signUnavailable ? (
        <Card className="p-3.5 text-xs text-muted-foreground">
          {language === 'en'
            ? (readiness.data?.actionHintEn ?? t('signUnavailable'))
            : (readiness.data?.actionHintVi ?? t('signUnavailable'))}
        </Card>
      ) : (
        <Card className="space-y-3 p-3.5">
          <form onSubmit={handleSubmit} className="space-y-3">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {SIGN_VY_OPS_DISPATCH_KINDS.map((kind) => {
                const active = selectedKind === kind;
                return (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSelectedKind(kind)}
                    data-testid={`vy-sign-ops-pack-${kind}`}
                    className={cn(
                      'flex min-h-11 w-full flex-col items-start justify-center rounded-md border px-3 py-2 text-left transition-colors',
                      active
                        ? 'border-primary bg-accent text-foreground'
                        : 'border-border bg-background text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                    )}
                  >
                    <span className="text-xs font-medium text-foreground">{t(`packs.${kind}.title`)}</span>
                    <span className="text-xs text-muted-foreground">{t(`packs.${kind}.hint`)}</span>
                  </button>
                );
              })}
            </div>

            <div className="space-y-2">
              <label htmlFor="vy-sign-ops-task-input" className="block text-xs font-medium text-foreground">
                {t('promptLabel')}
              </label>
              <input
                id="vy-sign-ops-task-input"
                type="text"
                value={taskText}
                onChange={(e) => setTaskText(e.target.value)}
                maxLength={600}
                placeholder={t('promptPlaceholder')}
                data-testid="vy-sign-ops-task-input"
                className="min-h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>

            <label
              htmlFor="vy-sign-ops-stage-tasks"
              className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground"
            >
              <Checkbox
                id="vy-sign-ops-stage-tasks"
                checked={stageTasks}
                onCheckedChange={(checked) => setStageTasks(checked === true)}
                data-testid="vy-sign-ops-stage-tasks"
              />
              <span>{t('stageTasksLabel')}</span>
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                disabled={dispatchMutation.isPending}
                onClick={handleRunSelected}
                data-testid="vy-sign-ops-run-selected"
                className={cn('min-h-11 px-3 text-xs', PHONE_TARGET)}
              >
                {dispatchMutation.isPending ? t('running') : t('runSelected')}
              </Button>
              <Button
                type="submit"
                size="sm"
                variant="outline"
                disabled={dispatchMutation.isPending || taskText.trim().length === 0}
                data-testid="vy-sign-ops-run-prompt"
                className={cn('min-h-11 px-3 text-xs', PHONE_TARGET)}
              >
                {t('runPrompt')}
              </Button>
            </div>
          </form>

          {dispatchMutation.isError ? (
            <ErrorText>{errorMessage(dispatchMutation.error)}</ErrorText>
          ) : null}

          <div
            role="status"
            aria-live="polite"
            data-testid="vy-sign-ops-result-announcement"
            className="sr-only"
          >
            {dispatchMutation.isPending
              ? t('running')
              : lastResult
                ? [
                    language === 'en' ? lastResult.summaryEn : lastResult.summaryVi,
                    (lastResult.pack.kind === 'stuck_signers_and_installments_pack'
                      ? lastResult.pack.pulse.truncated || lastResult.pack.installments.truncated
                      : lastResult.pack.truncated)
                      ? t('truncatedNote')
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' ')
                : ''}
          </div>

          {lastResult ? (
            <div
              data-testid="vy-sign-ops-result"
              className="space-y-2.5 rounded-md border border-border bg-muted/30 p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline">{t(`packs.${lastResult.kind}.title`)}</Badge>
                  <Badge variant="secondary">{t(`aiStates.${lastResult.ai}`)}</Badge>
                  <Badge variant="warning">{t('reviewOnlyBadge')}</Badge>
                </div>
                <span className="text-xs text-muted-foreground tabular-nums">{lastResult.asOf}</span>
              </div>

              <p className="text-xs text-foreground">
                {language === 'en' ? lastResult.summaryEn : lastResult.summaryVi}
              </p>

              {lastResult.rationale ? (
                <p className="text-xs text-muted-foreground">{lastResult.rationale}</p>
              ) : null}

              {lastResult.pack.kind === 'renewal_and_expiry_pack' &&
              lastResult.pack.alerts.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {lastResult.pack.alerts.slice(0, 12).map((alert, idx) => (
                    <Badge key={`${alert.alias}-${alert.kind}-${idx}`} variant="outline" className="tabular-nums">
                      {alert.alias}: {t(`alertKinds.${alert.kind}`)} ({t(`dayBuckets.${alert.dayBucket}`)})
                    </Badge>
                  ))}
                  {lastResult.pack.alerts.length > 12 ? (
                    <Badge variant="secondary" className="tabular-nums">
                      {t('moreAlerts', { count: String(lastResult.pack.alerts.length - 12) })}
                    </Badge>
                  ) : null}
                </div>
              ) : null}

              {lastResult.pack.kind === 'dossier_readiness_and_playbook_pack' &&
              lastResult.pack.dossier.attentionAliases.length > 0 ? (
                <ul className="flex flex-wrap gap-1.5" aria-label={t('packs.dossier_readiness_and_playbook_pack.title')}>
                  {lastResult.pack.dossier.attentionAliases.slice(0, 12).map((item, idx) => (
                    <li key={`${item.alias}-${idx}`} className="max-w-full">
                      <Badge
                        variant="outline"
                        className="h-auto max-w-full whitespace-normal py-1 text-left tabular-nums"
                      >
                        {item.alias}: {t(`dossierReadiness.${item.readinessStatus}`)}
                        {item.missingPieces.length > 0
                          ? ` (${item.missingPieces.map((p) => t(`taxPieces.${p}`)).join(', ')})`
                          : ''}
                        {item.highestPlaybookSeverity !== 'none'
                          ? ` - ${t(`playbookSeverities.${item.highestPlaybookSeverity}`)}`
                          : ''}
                      </Badge>
                    </li>
                  ))}
                  {lastResult.pack.dossier.attentionAliases.length > 12 ? (
                    <li>
                      <Badge variant="secondary" className="tabular-nums">
                        {t('moreAlerts', {
                          count: String(lastResult.pack.dossier.attentionAliases.length - 12),
                        })}
                      </Badge>
                    </li>
                  ) : null}
                </ul>
              ) : null}

              {lastResult.pack.kind === 'approvals_redlines_and_kyc_pack' &&
              lastResult.pack.attentionAliases.length > 0 ? (
                <ul className="flex flex-wrap gap-1.5" aria-label={t('packs.approvals_redlines_and_kyc_pack.title')}>
                  {lastResult.pack.attentionAliases.slice(0, 12).map((item, idx) => (
                    <li key={`${item.alias}-${idx}`} className="max-w-full">
                      <Badge
                        variant="outline"
                        className="h-auto max-w-full whitespace-normal py-1 text-left tabular-nums"
                      >
                        {item.alias}: {item.blockers.map((b) => t(`preSendBlockers.${b}`)).join(', ')} ({t(`preSendAges.${item.ageBucket}`)})
                      </Badge>
                    </li>
                  ))}
                  {lastResult.pack.attentionAliases.length > 12 ? (
                    <li>
                      <Badge variant="secondary" className="tabular-nums">
                        {t('moreAlerts', {
                          count: String(lastResult.pack.attentionAliases.length - 12),
                        })}
                      </Badge>
                    </li>
                  ) : null}
                </ul>
              ) : null}

              {lastResult.pack.kind === 'ca_webhooks_and_turnaround_health_pack' &&
              lastResult.pack.healthFlags.length > 0 ? (
                <ul
                  className="flex flex-wrap gap-1.5"
                  aria-label={t('packs.ca_webhooks_and_turnaround_health_pack.title')}
                >
                  {lastResult.pack.healthFlags.map((flag) => (
                    <li key={flag} className="max-w-full">
                      <Badge
                        variant="outline"
                        className="h-auto max-w-full whitespace-normal py-1 text-left"
                      >
                        {t(`caWebhookHealthFlags.${flag}`)}
                      </Badge>
                    </li>
                  ))}
                </ul>
              ) : null}

              {lastResult.pack.kind === 'vault_seal_and_scheduled_send_health_pack' &&
              lastResult.pack.healthFlags.length > 0 ? (
                <ul
                  className="flex flex-wrap gap-1.5"
                  aria-label={t('packs.vault_seal_and_scheduled_send_health_pack.title')}
                >
                  {lastResult.pack.healthFlags.map((flag) => (
                    <li key={flag} className="max-w-full">
                      <Badge
                        variant="outline"
                        className="h-auto max-w-full whitespace-normal py-1 text-left"
                      >
                        {t(`vaultSealHealthFlags.${flag}`)}
                      </Badge>
                    </li>
                  ))}
                </ul>
              ) : null}

              {lastResult.pack.kind === 'api_keys_templates_and_messaging_health_pack' &&
              lastResult.pack.healthFlags.length > 0 ? (
                <ul
                  className="flex flex-wrap gap-1.5"
                  aria-label={t('packs.api_keys_templates_and_messaging_health_pack.title')}
                >
                  {lastResult.pack.healthFlags.map((flag) => (
                    <li key={flag} className="max-w-full">
                      <Badge
                        variant="outline"
                        className="h-auto max-w-full whitespace-normal py-1 text-left"
                      >
                        {t(`apiKeysTemplatesMessagingHealthFlags.${flag}`)}
                      </Badge>
                    </li>
                  ))}
                </ul>
              ) : null}

              {(lastResult.pack.kind === 'stuck_signers_and_installments_pack'
                ? lastResult.pack.pulse.truncated || lastResult.pack.installments.truncated
                : lastResult.pack.truncated) ? (
                <p data-testid="vy-sign-ops-truncated-note" className="text-xs text-warning">
                  {t('truncatedNote')}
                </p>
              ) : null}

              {lastResult.draftTasks.length > 0 ? (
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">{t('draftTasksHeading')}</p>
                  <ul className="space-y-1 text-xs text-foreground">
                    {lastResult.draftTasks.map((task) => (
                      <li key={task.key} className="flex flex-wrap items-center justify-between gap-1">
                        <span>{language === 'en' ? task.titleEn : task.titleVi}</span>
                        <Badge variant="outline">{t(`priorities.${task.priority}`)}</Badge>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {lastResult.stagedTaskIds.length > 0 ? (
                <p className="text-xs font-medium text-foreground tabular-nums">
                  {t('stagedTasksNote', { count: String(lastResult.stagedTaskIds.length) })}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span className="text-xs text-muted-foreground">{t('noSideEffectsNote')}</span>
                <Link
                  to={PACK_LINKS[lastResult.kind]}
                  params={{ slug }}
                  className={cn('text-xs font-medium text-primary underline underline-offset-4', PHONE_TARGET)}
                >
                  {t('openSignScreen')}
                </Link>
              </div>
            </div>
          ) : null}
        </Card>
      )}
    </section>
  );
}
