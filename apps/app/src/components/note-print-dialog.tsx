// SPDX-License-Identifier: AGPL-3.0-only
// Clean printable / Save-as-PDF preview dialog for a single note (Wave 16A Slice 3, #7874).
// Uses usePrintInLight() so paper always renders in light theme and hides app chrome via `.note-print-sheet`.
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { useFormat } from '../i18n/provider.tsx';
import { Markdown, type CalloutVariant, type MarkdownEmbedBlock, type MarkdownImageRenderer } from '../lib/markdown.tsx';
import { usePrintInLight } from '../lib/print.ts';
import type { ReactNode } from 'react';

export interface NotePrintDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  body: string;
  visibility: 'private' | 'org';
  tags: readonly string[];
  updatedAt: string;
  calloutLabels?: Partial<Record<CalloutVariant, string>> | undefined;
  renderEmbed?: ((embed: MarkdownEmbedBlock) => ReactNode) | undefined;
  renderImage?: MarkdownImageRenderer | undefined;
  imagesLoading?: boolean | undefined;
  onPrint?: (() => void) | undefined;
}

export function NotePrintDialog({
  open,
  onOpenChange,
  title,
  body,
  visibility,
  tags,
  updatedAt,
  calloutLabels,
  renderEmbed,
  renderImage,
  imagesLoading = false,
  onPrint,
}: NotePrintDialogProps) {
  const t = useTranslations('notes');
  const tCommon = useTranslations('common');
  const f = useFormat();
  usePrintInLight();

  const displayTitle = title.trim() || t('printDialog.untitled');
  const triggerPrint = () => {
    if (onPrint) {
      onPrint();
      return;
    }
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tCommon('close')}
        className="max-h-[90dvh] max-w-4xl overflow-y-auto print:static print:max-h-none print:max-w-none print:translate-x-0 print:translate-y-0 print:overflow-visible print:border-0 print:p-0 print:shadow-none print:ring-0"
        data-testid="note-print-dialog"
      >
        <DialogHeader className="print:hidden">
          <DialogTitle>{t('printDialog.title')}</DialogTitle>
          <DialogDescription>{t('printDialog.description')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-end gap-2 print:hidden">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => onOpenChange(false)}
              data-testid="note-print-close"
            >
              {tCommon('close')}
            </Button>
            <Button
              type="button"
              className="min-h-11"
              loading={imagesLoading}
              disabled={imagesLoading}
              onClick={triggerPrint}
              data-testid="note-print-trigger"
            >
              {t('printDialog.printAction')}
            </Button>
          </div>

          <article
            className="note-print-sheet space-y-4 rounded-lg border border-border bg-background p-6 text-sm text-foreground print:rounded-none print:border-0 print:p-0"
            aria-label={displayTitle}
            data-testid="note-print-sheet"
          >
            <header className="space-y-2 border-b border-border pb-3">
              <h2 className="text-xl font-bold tracking-tight text-foreground" data-testid="note-print-title">
                {displayTitle}
              </h2>
              <div className="flex flex-wrap items-center gap-2 text-xs text-subtle-foreground">
                <Badge variant={visibility === 'org' ? 'secondary' : 'outline'} data-testid="note-print-visibility">
                  {visibility === 'org' ? t('shared') : t('private')}
                </Badge>
                <span>{t('updated', { when: f.dateTime(updatedAt) })}</span>
                {tags.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1" data-testid="note-print-tags">
                    {tags.map((tag) => (
                      <Badge key={tag} variant="outline">
                        #{tag}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            </header>

            <div className="min-h-24" data-testid="note-print-body">
              {body.trim() === '' ? (
                <p className="text-sm text-subtle-foreground">{t('emptyBody')}</p>
              ) : (
                <Markdown text={body} calloutLabels={calloutLabels} renderEmbed={renderEmbed} renderImage={renderImage} />
              )}
            </div>
          </article>
        </div>
      </DialogContent>
    </Dialog>
  );
}
