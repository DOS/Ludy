// SPDX-License-Identifier: AGPL-3.0-only
import { Button } from '@ludy/ui/components/button';
import { useTranslations } from 'use-intl';
import { DesktopDragStrip } from './desktop-drag-strip.tsx';

export function BootFailed() {
  const t = useTranslations('common');
  return (
    <main className="flex min-h-full items-center justify-center bg-background px-4">
      <DesktopDragStrip />
      <div className="max-w-md text-center">
        <h1 className="text-lg font-semibold text-foreground">{t('error')}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{t('unknownError')}</p>
        <div className="mt-6 flex justify-center">
          <Button variant="outline" size="lg" type="button" onClick={() => window.location.reload()}>
            {t('reload')}
          </Button>
        </div>
      </div>
    </main>
  );
}
