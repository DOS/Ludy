// SPDX-License-Identifier: AGPL-3.0-only
// 1-time dismissible non-blocking coachmark shown only inside full-screen Prepare Studio (Slice 87, #8763).
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import {
  readStudioCoachmarkDismissed,
  writeStudioCoachmarkDismissed,
} from '../../lib/sign-prepare-studio.ts';

export interface SignStudioCoachmarkProps {
  orgKey: string;
  onDismissed?: () => void;
}

export function SignStudioCoachmark({ orgKey, onDismissed }: SignStudioCoachmarkProps) {
  const t = useTranslations('sign.prepareStudio.coachmark');
  const [dismissed, setDismissed] = useState<boolean>(() => readStudioCoachmarkDismissed(orgKey));

  useEffect(() => {
    setDismissed(readStudioCoachmarkDismissed(orgKey));
  }, [orgKey]);

  if (dismissed) return null;

  const handleDismiss = () => {
    writeStudioCoachmarkDismissed(orgKey);
    setDismissed(true);
    onDismissed?.();
  };

  return (
    <aside
      aria-label={t('title')}
      data-testid="studio-coachmark"
      className="pointer-events-auto mx-auto mb-3 flex w-full max-w-2xl flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/30 bg-card px-3.5 py-2.5 shadow-sm"
    >
      <div className="min-w-0 space-y-1">
        <p className="text-xs font-semibold text-foreground">{t('title')}</p>
        <ol className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <li>1. {t('step1')}</li>
          <li>2. {t('step2')}</li>
          <li>3. {t('step3')}</li>
        </ol>
      </div>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        className="min-h-11 shrink-0"
        onClick={handleDismiss}
        data-testid="studio-coachmark-dismiss-btn"
      >
        {t('dismissButton')}
      </Button>
    </aside>
  );
}
