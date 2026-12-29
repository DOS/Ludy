// SPDX-License-Identifier: AGPL-3.0-only
// Snap a receipt with the phone's rear camera and send it into document intake (#13865). The photo takes the same steps as a file dropped on the intake screen:
// the document upload (its size and type checks included), then an item in the newest batch, where it waits for a person. Shown on touch devices only.
import { useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { client, errorMessage, orpc, queryClient, uploadDocument } from '../../lib/api.ts';
import { sendReceiptToIntake } from '../../lib/receipt-capture.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

export function ReceiptCaptureCard({ slug, legalEntityId }: { slug: string; legalEntityId: string | undefined }) {
  const t = useTranslations('financeOverview.simple.receipt');
  const ti = useTranslations('financeIntake');
  const inputRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async (file: File) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const outcome = await sendReceiptToIntake(
        {
          batchList: (input) => client.financeIntake.batchList(input),
          batchCreate: (input) => client.financeIntake.batchCreate(input),
          itemAdd: (input) => client.financeIntake.itemAdd(input),
          upload: uploadDocument,
        },
        file,
        legalEntityId,
        ti('defaultBatchLabel', { count: '1' }),
      );
      if (outcome === 'duplicate') setError(ti('uploadDuplicate'));
      else toast(t('sent'), 'success');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: orpc.financeIntake.batchList.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeIntake.batchGet.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeIntake.efficiencySummary.key() });
    }
  };

  return (
    <Card className="mt-4 hidden gap-3 p-4 pointer-coarse:flex" data-testid="receipt-capture">
      <div>
        <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t('hint')}</p>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        aria-label={t('button')}
        data-testid="receipt-capture-input"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void send(file);
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" className="min-h-11" loading={busy} disabled={busy} data-testid="receipt-capture-button" onClick={() => inputRef.current?.click()}>
          {t('button')}
        </Button>
        <Link to="/$slug/intake" params={{ slug }} className={cn(buttonVariants({ variant: 'ghost' }), 'min-h-11')}>
          {t('open')}
        </Link>
      </div>
      <p role="status" aria-live="polite" className="sr-only">
        {busy ? t('sending') : ''}
      </p>
      {error && <ErrorText>{error}</ErrorText>}
    </Card>
  );
}
