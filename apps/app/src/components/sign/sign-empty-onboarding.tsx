// SPDX-License-Identifier: AGPL-3.0-only
// 3-step visual onboarding empty state for /o/$slug/sign/envelopes when the org has 0 envelopes (Slice 86, #8762).
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { ProjectIcon, type ProjectIconName } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';

export interface SignEmptyOnboardingProps {
  slug: string;
  canWriteSign: boolean;
  onCreateNew: () => void;
  onOpenStarterTemplates: () => void;
}

interface OnboardingStepSpec {
  key: 'step1' | 'step2' | 'step3';
  icon: ProjectIconName;
  titleKey: 'dashboardV2.step1Title' | 'dashboardV2.step2Title' | 'dashboardV2.step3Title';
  hintKey: 'dashboardV2.step1Hint' | 'dashboardV2.step2Hint' | 'dashboardV2.step3Hint';
}

const ONBOARDING_STEPS: readonly OnboardingStepSpec[] = [
  {
    key: 'step1',
    icon: 'upload',
    titleKey: 'dashboardV2.step1Title',
    hintKey: 'dashboardV2.step1Hint',
  },
  {
    key: 'step2',
    icon: 'edit',
    titleKey: 'dashboardV2.step2Title',
    hintKey: 'dashboardV2.step2Hint',
  },
  {
    key: 'step3',
    icon: 'link',
    titleKey: 'dashboardV2.step3Title',
    hintKey: 'dashboardV2.step3Hint',
  },
];

export function SignEmptyOnboarding({
  slug,
  canWriteSign,
  onCreateNew,
  onOpenStarterTemplates,
}: SignEmptyOnboardingProps) {
  const t = useTranslations('sign');

  return (
    <section
      aria-label={t('dashboardV2.onboardingTitle')}
      data-testid="sign-empty-onboarding"
      className="rounded-xl border border-dashed border-border bg-muted/15 px-5 py-7 text-center sm:px-8"
    >
      <div className="mx-auto max-w-2xl space-y-5">
        <div className="space-y-1.5">
          <h2 className="text-base font-semibold tracking-tight text-foreground">
            {t('dashboardV2.onboardingTitle')}
          </h2>
          <p className="text-sm text-muted-foreground">{t('dashboardV2.onboardingSubtitle')}</p>
        </div>

        <ol className="grid grid-cols-1 gap-3 text-left sm:grid-cols-3" data-testid="sign-onboarding-steps">
          {ONBOARDING_STEPS.map((step) => (
            <li
              key={step.key}
              data-testid={`sign-onboarding-${step.key}`}
              className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3.5"
            >
              <span className="inline-flex size-8 items-center justify-center rounded-md bg-primary/10 text-primary">
                <ProjectIcon name={step.icon} className="size-4" aria-hidden="true" />
              </span>
              <p className="text-sm font-medium text-foreground">{t(step.titleKey)}</p>
              <p className="text-xs leading-relaxed text-muted-foreground">{t(step.hintKey)}</p>
            </li>
          ))}
        </ol>

        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          {canWriteSign ? (
            <>
              <Button
                type="button"
                className="min-h-11"
                onClick={onCreateNew}
                data-testid="sign-empty-create-btn"
              >
                {t('dashboardV2.onboardingCreateButton')}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={onOpenStarterTemplates}
                data-testid="sign-empty-starter-drafter-btn"
              >
                {t('dashboardV2.onboardingStarterButton')}
              </Button>
            </>
          ) : null}
          {slug ? (
            <Link
              to="/o/$slug/sign/templates"
              params={{ slug }}
              className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11')}
              data-testid="sign-empty-templates-link"
            >
              {t('emptyTemplatesLink')}
            </Link>
          ) : null}
        </div>
      </div>
    </section>
  );
}
