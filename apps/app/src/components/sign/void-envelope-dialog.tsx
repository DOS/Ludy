// SPDX-License-Identifier: AGPL-3.0-only
// Confirmation dialog for voiding an envelope from the row overflow menu (#7483, Slice 15b).
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ErrorText } from '../ui.tsx';
import { errorMessage } from '../../lib/api.ts';
import { signApi, type SignEnvelopeSummary } from '../../lib/sign-api.ts';
import { toast } from '../../lib/toast.ts';

export interface VoidEnvelopeDialogProps {
  envelope: Pick<SignEnvelopeSummary, 'id' | 'title'>;
  onClose: () => void;
  onVoided: () => Promise<void> | void;
}

export function VoidEnvelopeDialog({ envelope, onClose, onVoided }: VoidEnvelopeDialogProps) {
  const t = useTranslations('sign');
  const common = useTranslations('common');
  const [reason, setReason] = useState('');
  const [activeError, setActiveError] = useState<string | null>(null);

  const voidMutation = useMutation({
    mutationFn: () => signApi.voidEnvelope(envelope.id, reason.trim() || undefined),
    onSuccess: async () => {
      toast(t('rowMenu.voidedToast'));
      await onVoided();
      onClose();
    },
    onError: (err) => setActiveError(errorMessage(err)),
  });

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !voidMutation.isPending) onClose();
      }}
    >
      <DialogContent
        className="sm:max-w-md"
        closeLabel={common('close')}
        data-testid="sign-void-envelope-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('rowMenu.voidDialogTitle', { title: envelope.title })}</DialogTitle>
          <DialogDescription>{t('rowMenu.voidDialogDescription')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          {activeError ? <ErrorText>{activeError}</ErrorText> : null}
          <div className="space-y-1.5">
            <Label htmlFor="sign-void-reason-input">{t('rowMenu.voidReasonLabel')}</Label>
            <Input
              id="sign-void-reason-input"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={t('rowMenu.voidReasonPlaceholder')}
              maxLength={300}
              data-testid="sign-void-reason-input"
            />
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={voidMutation.isPending}
            onClick={onClose}
          >
            {common('cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            loading={voidMutation.isPending}
            onClick={() => voidMutation.mutate()}
            data-testid="sign-void-confirm-btn"
          >
            {t('rowMenu.voidConfirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
