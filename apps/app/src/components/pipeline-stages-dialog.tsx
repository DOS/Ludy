// SPDX-License-Identifier: AGPL-3.0-only
// In-place Clarify-style Pipeline Stage Manager dialog on Deals (#10660): wraps PipelineSettings
// with live per-stage deal counts from the board and a footer link to full Sales Settings.
import { Link } from '@tanstack/react-router';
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { PipelineSettings } from './pipeline-settings.tsx';
import { SALES_PROCESS_ID } from './sales-process-card.tsx';

export interface PipelineStagesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  dealCountsByStage?: ReadonlyMap<string, number> | undefined;
  initialPipelineId?: string | null | undefined;
}

export function PipelineStagesDialog({
  open,
  onOpenChange,
  slug,
  dealCountsByStage,
  initialPipelineId = null,
}: PipelineStagesDialogProps) {
  const t = useTranslations('deals.pipeline');
  const common = useTranslations('common');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" closeLabel={common('close')} data-testid="pipeline-stages-dialog">
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDescription')}</DialogDescription>
        </DialogHeader>
        {open && <PipelineSettings dealCountsByStage={dealCountsByStage} initialPipelineId={initialPipelineId} showHeader={false} />}
        <DialogFooter className="items-center sm:justify-between">
          <Link
            to="/$slug/settings/sales"
            params={{ slug }}
            hash={SALES_PROCESS_ID}
            onClick={() => onOpenChange(false)}
            data-testid="pipeline-stages-settings-link"
            className={`inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground hover:underline ${PHONE_TARGET}`}
          >
            <ProjectIcon name="externalLink" className="size-3.5" />
            {t('openSalesSettings')}
          </Link>
          <Button type="button" variant="outline" size="sm" className={PHONE_TARGET} onClick={() => onOpenChange(false)}>
            {common('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
