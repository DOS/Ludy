// SPDX-License-Identifier: AGPL-3.0-only
// Wave 48A (Slice 159, #12779): Envelope Print & Physical Filing Cover Sheet modal
// (Phieu luu ho so giay A4) with editable client-side physical archive metadata
// (binder/shelf/keeper note), live A4 preview, and 1-click Print / Download HTML.
// 100% deterministic / AI-off, @ludy/ui primitives only, >= 44px touch targets.
import { useEffect, useId, useMemo, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import {
  buildFilingCoverFilename,
  buildFilingCoverSheetHtml,
  buildFilingCoverSheetModel,
  downloadFilingCoverHtml,
  type FilingCoverEnvelopeInput,
  type FilingCoverFieldLike,
  type FilingCoverLocale,
  type FilingCoverPartyInput,
} from '../../features/sign/filing-cover-sheet.ts';
import { openBulkRosterPrintableSheet } from '../../lib/sign-bulk-roster.ts';

export interface FilingCoverSheetModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly envelope: FilingCoverEnvelopeInput;
  readonly parties: readonly FilingCoverPartyInput[];
  readonly fields?: readonly FilingCoverFieldLike[] | null | undefined;
  readonly orgName?: string | null | undefined;
  readonly orgTaxId?: string | null | undefined;
  readonly origin?: string | null | undefined;
  readonly generatedAtIso?: string | null | undefined;
  readonly triggerRef?: RefObject<HTMLElement | null> | undefined;
  readonly onPrintHtml?: ((html: string, fallbackFilename: string) => boolean) | undefined;
  readonly onDownloadHtml?: ((filename: string, html: string) => void) | undefined;
}

function FilingCoverSheetModalBody({
  onOpenChange,
  envelope,
  parties,
  fields,
  orgName,
  orgTaxId,
  origin,
  generatedAtIso,
  triggerRef,
  onPrintHtml = openBulkRosterPrintableSheet,
  onDownloadHtml = downloadFilingCoverHtml,
}: Omit<FilingCoverSheetModalProps, 'open'>) {
  const t = useTranslations('sign.filingCover');
  const common = useTranslations('common');
  const rawLocale = useLocale();
  const locale: FilingCoverLocale = rawLocale.startsWith('en') ? 'en' : 'vi';

  const binderId = useId();
  const shelfId = useId();
  const keeperId = useId();

  const [binderCode, setBinderCode] = useState('');
  const [shelfLocation, setShelfLocation] = useState('');
  const [keeperNote, setKeeperNote] = useState('');
  const [statusMessage, setStatusMessage] = useState('');

  useEffect(() => {
    setBinderCode('');
    setShelfLocation('');
    setKeeperNote('');
    setStatusMessage('');
  }, [envelope.id]);

  const model = useMemo(
    () =>
      buildFilingCoverSheetModel({
        envelope,
        parties,
        fields,
        orgName,
        orgTaxId,
        origin,
        locale,
        archive: {
          binderCode,
          shelfLocation,
          keeperNote,
        },
        generatedAtIso,
      }),
    [
      envelope,
      parties,
      fields,
      orgName,
      orgTaxId,
      origin,
      locale,
      binderCode,
      shelfLocation,
      keeperNote,
      generatedAtIso,
    ],
  );

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen && triggerRef?.current?.isConnected) {
      const target = triggerRef.current;
      window.setTimeout(() => {
        if (target.isConnected) target.focus();
      }, 0);
    }
  };

  const handlePrint = () => {
    const html = buildFilingCoverSheetHtml(model);
    const filename = buildFilingCoverFilename(
      model.contractTitle,
      model.contractCode,
      envelope.completedAt ?? generatedAtIso,
    );
    const opened = onPrintHtml(html, filename);
    setStatusMessage(opened ? t('printOpenedStatus') : t('printFallbackDownloadedStatus'));
  };

  const handleDownload = () => {
    const html = buildFilingCoverSheetHtml(model);
    const filename = buildFilingCoverFilename(
      model.contractTitle,
      model.contractCode,
      envelope.completedAt ?? generatedAtIso,
    );
    onDownloadHtml(filename, html);
    setStatusMessage(t('downloadDoneStatus'));
  };

  return (
    <Dialog open={true} onOpenChange={handleOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        finalFocus={triggerRef}
        className="min-w-0 max-h-[92dvh] overflow-y-auto sm:max-w-4xl"
        data-testid="sign-filing-cover-modal"
      >
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDescription')}</DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Editable client-side physical archive metadata */}
          <section
            aria-label={t('archiveFormTitle')}
            className="min-w-0 space-y-3 rounded-xl border border-border bg-muted/20 p-3.5 lg:col-span-4"
            data-testid="sign-filing-cover-form"
          >
            <div className="space-y-0.5">
              <h3 className="text-sm font-semibold text-foreground">{t('archiveFormTitle')}</h3>
              <p className="text-xs text-muted-foreground">{t('archiveFormHint')}</p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={binderId} className="text-xs font-medium text-foreground">
                {t('binderLabel')}
              </Label>
              <Input
                id={binderId}
                type="text"
                value={binderCode}
                maxLength={120}
                placeholder={t('binderPlaceholder')}
                onChange={(e) => setBinderCode(e.target.value)}
                className="min-h-11"
                data-testid="sign-filing-cover-binder-input"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={shelfId} className="text-xs font-medium text-foreground">
                {t('shelfLabel')}
              </Label>
              <Input
                id={shelfId}
                type="text"
                value={shelfLocation}
                maxLength={120}
                placeholder={t('shelfPlaceholder')}
                onChange={(e) => setShelfLocation(e.target.value)}
                className="min-h-11"
                data-testid="sign-filing-cover-shelf-input"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={keeperId} className="text-xs font-medium text-foreground">
                {t('keeperLabel')}
              </Label>
              <Textarea
                id={keeperId}
                rows={3}
                value={keeperNote}
                maxLength={300}
                placeholder={t('keeperPlaceholder')}
                onChange={(e) => setKeeperNote(e.target.value)}
                className="min-h-20"
                data-testid="sign-filing-cover-keeper-input"
              />
            </div>
          </section>

          {/* Live A4 cover sheet preview */}
          <article
            aria-label={t('previewAriaLabel', { title: model.contractTitle })}
            className="min-w-0 space-y-3.5 rounded-xl border border-border bg-card p-4 text-foreground shadow-xs lg:col-span-8"
            data-testid="sign-filing-cover-preview"
          >
            <header className="space-y-1.5 border-b-2 border-border pb-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <p className="text-xs font-semibold text-muted-foreground">{t('sheetKicker')}</p>
                  {model.orgName ? (
                    <p
                      className="text-xs font-medium text-foreground [overflow-wrap:anywhere]"
                      data-testid="sign-filing-cover-org"
                    >
                      {model.orgName}
                      {model.orgTaxId ? ` (${t('taxIdShort')}: ${model.orgTaxId})` : ''}
                    </p>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="success" data-testid="sign-filing-cover-status-badge">
                    {t('completedBadge')}
                  </Badge>
                  {model.sealStatus === 'sealed' ? (
                    <Badge variant="outline" data-testid="sign-filing-cover-sealed-badge">
                      {t('sealedBadge')}
                    </Badge>
                  ) : null}
                </div>
              </div>

              <h2
                className="text-base font-bold leading-snug text-foreground [overflow-wrap:anywhere]"
                data-testid="sign-filing-cover-title"
              >
                {model.contractTitle}
              </h2>
            </header>

            <dl className="grid grid-cols-1 gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs sm:grid-cols-2">
              <div className="min-w-0 space-y-0.5">
                <dt className="text-muted-foreground">{t('contractCodeLabel')}</dt>
                <dd
                  className="font-mono font-semibold text-foreground [overflow-wrap:anywhere]"
                  data-testid="sign-filing-cover-code"
                >
                  {model.contractCode ?? t('notRecorded')}
                </dd>
              </div>
              <div className="min-w-0 space-y-0.5">
                <dt className="text-muted-foreground">{t('completedAtLabel')}</dt>
                <dd
                  className="font-semibold text-foreground tabular-nums [overflow-wrap:anywhere]"
                  data-testid="sign-filing-cover-completed-at"
                >
                  {model.completedAtIct ? `${model.completedAtIct} (GMT+7)` : t('notRecorded')}
                </dd>
              </div>
              <div className="min-w-0 space-y-0.5">
                <dt className="text-muted-foreground">{t('binderLabel')}</dt>
                <dd
                  className="font-medium text-foreground [overflow-wrap:anywhere]"
                  data-testid="sign-filing-cover-binder-value"
                >
                  {model.archive.binderCode || t('notRecorded')}
                </dd>
              </div>
              <div className="min-w-0 space-y-0.5">
                <dt className="text-muted-foreground">{t('shelfLabel')}</dt>
                <dd
                  className="font-medium text-foreground [overflow-wrap:anywhere]"
                  data-testid="sign-filing-cover-shelf-value"
                >
                  {model.archive.shelfLocation || t('notRecorded')}
                </dd>
              </div>
              <div className="min-w-0 space-y-0.5 sm:col-span-2">
                <dt className="text-muted-foreground">{t('keeperLabel')}</dt>
                <dd
                  className="whitespace-pre-line font-medium text-foreground [overflow-wrap:anywhere]"
                  data-testid="sign-filing-cover-keeper-value"
                >
                  {model.archive.keeperNote || t('notRecorded')}
                </dd>
              </div>
            </dl>

            <section aria-label={t('partiesSectionTitle')} className="space-y-1.5">
              <h3 className="text-xs font-semibold text-muted-foreground">
                {t('partiesSectionTitle')}
              </h3>
              {model.parties.length === 0 ? (
                <p className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                  {t('emptyParties')}
                </p>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-border">
                  <Table data-testid="sign-filing-cover-parties-table">
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-10">{t('colOrder')}</TableHead>
                        <TableHead>{t('colParty')}</TableHead>
                        <TableHead>{t('colRole')}</TableHead>
                        <TableHead>{t('colTaxId')}</TableHead>
                        <TableHead>{t('colSignedAt')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {model.parties.map((party) => (
                        <TableRow key={party.id} data-testid={`sign-filing-cover-party-${party.id}`}>
                          <TableCell className="text-xs text-muted-foreground tabular-nums">
                            {party.order}
                          </TableCell>
                          <TableCell className="whitespace-normal text-xs font-medium text-foreground [overflow-wrap:anywhere]">
                            {party.name}
                          </TableCell>
                          <TableCell className="whitespace-normal text-xs text-foreground [overflow-wrap:anywhere]">
                            {party.role}
                          </TableCell>
                          <TableCell className="font-mono text-xs text-foreground [overflow-wrap:anywhere]">
                            {party.taxId ?? t('notRecorded')}
                          </TableCell>
                          <TableCell className="text-xs text-foreground tabular-nums">
                            {party.signedAtIct ? `${party.signedAtIct} (GMT+7)` : t('notRecorded')}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
              {model.omittedPartiesCount > 0 ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="sign-filing-cover-omitted-parties"
                >
                  {t('omittedPartiesNote', { count: String(model.omittedPartiesCount) })}
                </p>
              ) : null}
            </section>

            <footer
              className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:flex-row sm:items-center sm:justify-between"
              data-testid="sign-filing-cover-verify-footer"
            >
              <div className="min-w-0 flex-1 space-y-1.5 text-xs">
                <p className="font-semibold text-muted-foreground">
                  {model.sha256Source === 'sealed' ? t('sha256SealedLabel') : t('sha256SourceLabel')}
                </p>
                <p
                  className="break-all font-mono text-xs font-medium text-foreground"
                  data-testid="sign-filing-cover-sha256"
                >
                  {model.documentSha256 ?? t('sha256Unavailable')}
                </p>
                {model.verifyUrl || model.verifyPath ? (
                  <p
                    className="break-all font-mono text-xs text-muted-foreground"
                    data-testid="sign-filing-cover-verify-url"
                  >
                    {model.verifyUrl ?? model.verifyPath}
                  </p>
                ) : null}
                <p className="text-xs text-muted-foreground">{t('safetyNote')}</p>
              </div>

              <div className="flex shrink-0 flex-col items-center gap-1">
                {model.qr ? (
                  <div
                    className="flex items-center justify-center rounded-lg border border-border bg-image-surface p-2 text-foreground dark:text-background"
                    data-testid="sign-filing-cover-qr-wrap"
                  >
                    <svg
                      role="img"
                      aria-label={t('qrAriaLabel', { title: model.contractTitle })}
                      viewBox={model.qr.viewBox}
                      className="size-24"
                      shapeRendering="crispEdges"
                      data-testid="sign-filing-cover-qr-svg"
                    >
                      <path d={model.qr.d} fill="currentColor" />
                    </svg>
                  </div>
                ) : (
                  <Alert className="max-w-44" data-testid="sign-filing-cover-qr-unavailable">
                    <AlertDescription className="text-xs">{t('qrUnavailableHint')}</AlertDescription>
                  </Alert>
                )}
                <span className="max-w-32 text-center text-xs text-muted-foreground">
                  {t('qrScanCaption')}
                </span>
              </div>
            </footer>
          </article>
        </div>

        <div
          role="status"
          aria-live="polite"
          data-testid="sign-filing-cover-status"
          className={statusMessage ? 'text-xs text-foreground [overflow-wrap:anywhere]' : 'sr-only'}
        >
          {statusMessage}
        </div>

        <DialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 w-full sm:w-auto"
            onClick={() => handleOpenChange(false)}
            data-testid="sign-filing-cover-close-btn"
          >
            {common('close')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 w-full sm:w-auto"
            onClick={handleDownload}
            data-testid="sign-filing-cover-download-btn"
          >
            {t('downloadHtmlButton')}
          </Button>
          <Button
            type="button"
            className="min-h-11 w-full sm:w-auto"
            onClick={handlePrint}
            data-testid="sign-filing-cover-print-btn"
          >
            {t('printButton')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Lazy-mounted A4 physical filing cover sheet modal: mounts nothing while closed. */
export function FilingCoverSheetModal({ open, ...rest }: FilingCoverSheetModalProps) {
  if (!open) return null;
  return <FilingCoverSheetModalBody {...rest} />;
}
