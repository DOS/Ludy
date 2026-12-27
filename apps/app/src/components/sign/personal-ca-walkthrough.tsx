// SPDX-License-Identifier: AGPL-3.0-only
// Guided 3-step Personal CA Sandbox walkthrough and read-only public CA readiness strip (#12562).
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import type { SignCaConnectionRecord, SignCaProvider } from '../../lib/sign-api.ts';

export const LIVE_CA_READINESS_PROVIDERS: readonly Exclude<SignCaProvider, 'sandbox'>[] = [
  'misa_wesign',
  'vnpt_smartca',
  'viettel_mysign',
];

export interface PersonalCaWalkthroughState {
  step1Done: boolean;
  step2Done: boolean;
  currentStep: 1 | 2 | 3;
}

export function derivePersonalCaWalkthroughState(
  sandboxConnection: SignCaConnectionRecord | null,
): PersonalCaWalkthroughState {
  const step1Done = sandboxConnection !== null && sandboxConnection.status === 'active';
  const step2Done = step1Done && sandboxConnection.lastTestState === 'works';
  const currentStep: 1 | 2 | 3 = !step1Done ? 1 : !step2Done ? 2 : 3;
  return { step1Done, step2Done, currentStep };
}

export interface PersonalCaWalkthroughProps {
  sandboxConnection: SignCaConnectionRecord | null;
  liveCaEnabled: boolean;
  canEdit: boolean;
  busy?: boolean | undefined;
  envelopesHref?: string | null | undefined;
  onEnableSandbox?: (() => void) | undefined;
  onTestSandbox?: ((connectionId: string) => void) | undefined;
}

export function PersonalCaWalkthrough({
  sandboxConnection,
  liveCaEnabled,
  canEdit,
  busy = false,
  envelopesHref = null,
  onEnableSandbox,
  onTestSandbox,
}: PersonalCaWalkthroughProps) {
  const t = useTranslations('sign.ca');
  const { step1Done, step2Done, currentStep } = derivePersonalCaWalkthroughState(sandboxConnection);

  const stepBadgeVariant = (done: boolean, step: 1 | 2 | 3): 'success' | 'brand' | 'outline' => {
    if (done) return 'success';
    if (currentStep === step) return 'brand';
    return 'outline';
  };

  const stepBadgeLabel = (done: boolean, step: 1 | 2 | 3): string => {
    if (done) return t('walkthrough.stepStatusDone');
    if (currentStep === step) return t('walkthrough.stepStatusCurrent');
    return t('walkthrough.stepStatusPending');
  };

  return (
    <Card data-testid="personal-ca-walkthrough-card">
      <CardHeader className="space-y-1">
        <CardTitle className="text-base">{t('walkthrough.title')}</CardTitle>
        <CardDescription>{t('walkthrough.subtitle')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div
          className="space-y-2 rounded-md border border-border bg-muted/30 p-3"
          data-testid="personal-ca-comparison-box"
        >
          <p className="text-xs font-semibold text-foreground">{t('walkthrough.comparisonTitle')}</p>
          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="space-y-1 rounded border border-border bg-card p-2.5">
              <p className="text-xs font-medium text-foreground">{t('walkthrough.freeEsignLabel')}</p>
              <p className="text-xs text-muted-foreground">{t('walkthrough.freeEsignDetail')}</p>
            </div>
            <div className="space-y-1 rounded border border-border bg-card p-2.5">
              <p className="text-xs font-medium text-foreground">{t('walkthrough.publicCaLabel')}</p>
              <p className="text-xs text-muted-foreground">{t('walkthrough.publicCaDetail')}</p>
            </div>
          </div>
        </div>

        <ol className="grid gap-3 md:grid-cols-3" data-testid="personal-ca-walkthrough-steps">
          <li
            className="flex flex-col justify-between gap-3 rounded-md border border-border bg-card p-3"
            data-testid="personal-ca-walkthrough-step-1"
          >
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-xs font-semibold text-foreground">{t('walkthrough.step1Title')}</span>
                <Badge
                  variant={stepBadgeVariant(step1Done, 1)}
                  data-testid="personal-ca-walkthrough-step-1-badge"
                >
                  {stepBadgeLabel(step1Done, 1)}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">{t('walkthrough.step1Detail')}</p>
            </div>
            {canEdit && !step1Done && onEnableSandbox ? (
              <Button
                type="button"
                size="sm"
                className="min-h-11 w-full"
                loading={busy}
                onClick={onEnableSandbox}
                data-testid="personal-ca-walkthrough-step1-btn"
              >
                {t('walkthrough.step1Action')}
              </Button>
            ) : null}
          </li>

          <li
            className="flex flex-col justify-between gap-3 rounded-md border border-border bg-card p-3"
            data-testid="personal-ca-walkthrough-step-2"
          >
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-xs font-semibold text-foreground">{t('walkthrough.step2Title')}</span>
                <Badge
                  variant={stepBadgeVariant(step2Done, 2)}
                  data-testid="personal-ca-walkthrough-step-2-badge"
                >
                  {stepBadgeLabel(step2Done, 2)}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">{t('walkthrough.step2Detail')}</p>
            </div>
            {canEdit && step1Done && !step2Done && sandboxConnection && onTestSandbox ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 w-full"
                loading={busy}
                onClick={() => onTestSandbox(sandboxConnection.id)}
                data-testid="personal-ca-walkthrough-step2-btn"
              >
                {t('walkthrough.step2Action')}
              </Button>
            ) : null}
          </li>

          <li
            className="flex flex-col justify-between gap-3 rounded-md border border-border bg-card p-3"
            data-testid="personal-ca-walkthrough-step-3"
          >
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-xs font-semibold text-foreground">{t('walkthrough.step3Title')}</span>
                <Badge
                  variant={stepBadgeVariant(false, 3)}
                  data-testid="personal-ca-walkthrough-step-3-badge"
                >
                  {stepBadgeLabel(false, 3)}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">{t('walkthrough.step3Detail')}</p>
            </div>
            {envelopesHref && envelopesHref.startsWith('/') && !envelopesHref.startsWith('//') ? (
              <a
                href={envelopesHref}
                className="inline-flex min-h-11 w-full items-center justify-center rounded-md border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="personal-ca-walkthrough-step3-link"
              >
                {t('walkthrough.step3Action')}
              </a>
            ) : null}
          </li>
        </ol>

        <div
          className="space-y-2 rounded-md border border-border bg-muted/20 p-3"
          data-testid="personal-ca-live-readiness"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">{t('walkthrough.readinessTitle')}</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {liveCaEnabled ? t('walkthrough.readinessHintReady') : t('walkthrough.readinessHintGated')}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {LIVE_CA_READINESS_PROVIDERS.map((provider) => (
              <div
                key={provider}
                className="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
                data-testid={`personal-ca-readiness-${provider}`}
              >
                <span className="font-medium text-foreground">
                  {t(`walkthrough.readinessProviders.${provider}`)}
                </span>
                <Badge variant={liveCaEnabled ? 'success' : 'brand'}>
                  {liveCaEnabled
                    ? t('walkthrough.readinessReadyBadge')
                    : t('walkthrough.readinessGatedBadge')}
                </Badge>
              </div>
            ))}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
