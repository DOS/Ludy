// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslations } from 'use-intl';
import { vietnamToday, type BankLine, type DocumentRequestCreateResult } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { Input } from '@ludy/ui/components/input';
import { Textarea } from '@ludy/ui/components/textarea';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { copyText, documentRequestShareUrl } from '../lib/document-request-link.ts';
import { toast } from '../lib/toast.ts';
import { useFormat } from '../i18n/provider.tsx';
import { DateInput } from './date-input.tsx';

export type DocumentRequestDrawerChannel = 'zalo_copy' | 'link';

export interface CreatedUploadLink {
  url: string;
  expiresAt: string | null;
}

export function DocumentRequestDrawer({
  bankLines,
  legalEntityId,
  open,
  onOpenChange,
  drawerId,
  finalFocus,
  initialCreatedLink,
  initialRecipientName,
  initialNote,
  onCreated,
}: {
  bankLines: readonly BankLine[];
  legalEntityId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  drawerId?: string | undefined;
  finalFocus?: ComponentProps<typeof SheetContent>['finalFocus'] | undefined;
  initialCreatedLink?: CreatedUploadLink | null | undefined;
  initialRecipientName?: string | undefined;
  initialNote?: string | undefined;
  onCreated?: ((result: DocumentRequestCreateResult) => void) | undefined;
}) {
  const t = useTranslations('bank');
  const tCommon = useTranslations('common');
  const f = useFormat();

  const [recipientName, setRecipientName] = useState(() => initialRecipientName ?? '');
  const [channel, setChannel] = useState<DocumentRequestDrawerChannel>('zalo_copy');
  const [includeUploadLink, setIncludeUploadLink] = useState(true);
  const [dueDate, setDueDate] = useState<string | undefined>();
  const [note, setNote] = useState(() => initialNote ?? '');

  const [createdLink, setCreatedLink] = useState<CreatedUploadLink | null>(initialCreatedLink ?? null);
  const [copiedZalo, setCopiedZalo] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const prevOpenRef = useRef(open);

  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setRecipientName(initialRecipientName ?? '');
      setChannel('zalo_copy');
      setIncludeUploadLink(true);
      setNote(initialNote ?? '');
      setDueDate(undefined);
      setCreatedLink(initialCreatedLink ?? null);
      setCopiedLink(false);
      setCopiedZalo(false);
    }
    prevOpenRef.current = open;
  }, [open, initialRecipientName, initialNote, initialCreatedLink]);

  const shouldGenerateLink = channel === 'link' || includeUploadLink;

  const { mutate: createRequest, isPending } = useMutation({
    mutationFn: async (): Promise<DocumentRequestCreateResult> => {
      return client.financeDocumentRequests.create({
        legalEntityId,
        bankLineIds: bankLines.map((l) => l.id),
        recipientName: recipientName.trim(),
        channel,
        generateLink: shouldGenerateLink,
        ...(dueDate ? { dueDate } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
    },
    onSuccess: (result) => {
      toast(t('document_request_created'), 'success');
      void queryClient.invalidateQueries({ queryKey: orpc.financeDocumentRequests.byBankLines.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeDocumentRequests.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeBooksHealth.summary.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.citEvidenceChecklist.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.tbSupportingRollForward.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.taxAuditDossierPreview.key() });
      onCreated?.(result);
      if (result.uploadToken) {
        const origin = typeof window !== 'undefined' ? window.location.origin : '';
        setCreatedLink({
          url: documentRequestShareUrl(origin, result.uploadToken),
          expiresAt: result.linkExpiresAt ?? null,
        });
      } else {
        setCreatedLink(null);
        setCopiedLink(false);
        setCopiedZalo(false);
        onOpenChange(false);
      }
    },
    onError: (err) => {
      toast(`${t('document_request_failed')}: ${errorMessage(err)}`, 'error');
    },
  });

  const handleOpenChange = (next: boolean) => {
    if (!next && isPending) return;
    if (!next) {
      setCreatedLink(null);
      setCopiedLink(false);
      setCopiedZalo(false);
    }
    onOpenChange(next);
  };

  const formatMessage = (maxLines?: number, uploadUrl?: string) => {
    const shown = maxLines !== undefined ? bankLines.slice(0, maxLines) : bankLines;
    const parts: string[] = [t('document_request_message_header')];
    if (note.trim()) parts.push(note.trim());
    const linesText = [
      t('document_request_message_lines_heading'),
      ...shown.map((l) => `- ${f.date(l.date)}: ${f.money(l.amount)} - ${l.description}`),
    ];
    if (maxLines !== undefined && bankLines.length > maxLines) {
      linesText.push(t('document_request_message_more', { count: String(bankLines.length - maxLines) }));
    }
    parts.push(linesText.join('\n'));
    if (uploadUrl) {
      parts.push(t('document_request_message_upload_link', { url: uploadUrl }));
    }
    return parts.join('\n\n');
  };

  const handleCopyZalo = async () => {
    const text = `${formatMessage(undefined, createdLink?.url)}\n`;
    const ok = await copyText(text, { clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined });
    if (ok) {
      setCopiedZalo(true);
      setTimeout(() => setCopiedZalo(false), 2000);
    } else {
      toast(tCommon('copy_failed'), 'error');
    }
  };

  const handleCopyLink = async () => {
    if (!createdLink) return;
    const ok = await copyText(createdLink.url, { clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined });
    if (ok) {
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    } else {
      toast(tCommon('copy_failed'), 'error');
    }
  };

  return (
    <Sheet open={open} onOpenChange={handleOpenChange}>
      <SheetContent
        id={drawerId}
        closeLabel={t('cancel')}
        {...(finalFocus === undefined ? {} : { finalFocus })}
        className="w-full sm:max-w-xl"
        aria-describedby="document-request-drawer-desc"
      >
        <SheetHeader>
          <SheetTitle>{t('document_request_title')}</SheetTitle>
          <SheetDescription id="document-request-drawer-desc">{t('document_request_desc', { count: String(bankLines.length) })}</SheetDescription>
        </SheetHeader>

        {createdLink ? (
          <>
            <SheetBody className="flex flex-col gap-4" data-testid="doc-request-created-link-banner">
              <div className="space-y-3 rounded-md border border-border bg-muted/40 p-4">
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-foreground" role="status">{t('upload_link_ready_title')}</p>
                  <p className="text-xs text-muted-foreground">{t('upload_link_once_notice')}</p>
                  {createdLink.expiresAt && (
                    <p className="text-xs text-muted-foreground">
                      {t('upload_link_expires', { date: f.date(vietnamToday(new Date(createdLink.expiresAt))) })}
                    </p>
                  )}
                </div>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    readOnly
                    value={createdLink.url}
                    aria-label={t('upload_link_input_label')}
                    className="min-h-11 font-mono text-xs"
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <Button type="button" onClick={() => void handleCopyLink()} className="min-h-11 shrink-0">
                    {copiedLink ? <ProjectIcon name="check" className="mr-2 h-4 w-4" /> : <ProjectIcon name="template" className="mr-2 h-4 w-4" />}
                    {copiedLink ? t('copied') : t('copy_upload_link')}
                  </Button>
                </div>
              </div>

              {bankLines.length > 0 && (
                <div className="rounded-md border border-border bg-muted/30 p-4">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-foreground">{t('preview_zalo_with_link')}</span>
                    <Button type="button" variant="outline" size="sm" onClick={() => void handleCopyZalo()} className="min-h-11">
                      {copiedZalo ? <ProjectIcon name="check" className="mr-2 h-4 w-4" /> : <ProjectIcon name="template" className="mr-2 h-4 w-4" />}
                      {copiedZalo ? t('copied') : t('copy_zalo_with_link')}
                    </Button>
                  </div>
                  <div className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                    {formatMessage(3, createdLink.url)}
                  </div>
                </div>
              )}
            </SheetBody>
            <SheetFooter>
              <Button type="button" onClick={() => handleOpenChange(false)} className="min-h-11">
                {t('done')}
              </Button>
            </SheetFooter>
          </>
        ) : (
          <>
            <SheetBody className="flex flex-col gap-4">
              <div>
                <Label htmlFor="req-name">{t('recipient_name')}</Label>
                <Input id="req-name" value={recipientName} onChange={(e) => setRecipientName(e.target.value)} minLength={1} className="min-h-11" />
              </div>

              <div>
                <Label htmlFor="req-channel">{t('channel')}</Label>
                <NativeSelect
                  id="req-channel"
                  value={channel}
                  onChange={(e) => {
                    const next = e.target.value === 'link' ? 'link' : 'zalo_copy';
                    setChannel(next);
                    if (next === 'link') setIncludeUploadLink(true);
                  }}
                  className="min-h-11"
                >
                  <NativeSelectOption value="zalo_copy">{t('channel_zalo_copy')}</NativeSelectOption>
                  <NativeSelectOption value="link">{t('channel_link')}</NativeSelectOption>
                </NativeSelect>
              </div>

              {channel === 'zalo_copy' && (
                <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                  <Checkbox
                    id="req-generate-link"
                    checked={includeUploadLink}
                    onCheckedChange={(checked) => setIncludeUploadLink(checked === true)}
                  />
                  <span>{t('include_upload_link')}</span>
                </label>
              )}

              <div>
                <Label htmlFor="req-due-date">{t('due_date')}</Label>
                <DateInput id="req-due-date" value={dueDate ?? ''} onChange={setDueDate} />
              </div>

              <div>
                <Label htmlFor="req-note">{t('note_optional')}</Label>
                <Textarea id="req-note" value={note} onChange={(e) => setNote(e.target.value)} rows={3} />
              </div>

              {bankLines.length > 0 && (
                <div className="rounded-md border border-border bg-muted/30 p-4">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-foreground">{t('preview_zalo')}</span>
                    <Button type="button" variant="outline" size="sm" onClick={() => void handleCopyZalo()} className="min-h-11">
                      {copiedZalo ? <ProjectIcon name="check" className="mr-2 h-4 w-4" /> : <ProjectIcon name="template" className="mr-2 h-4 w-4" />}
                      {copiedZalo ? t('copied') : t('copy')}
                    </Button>
                  </div>
                  <div className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                    {formatMessage(3)}
                  </div>
                  {shouldGenerateLink && (
                    <p className="mt-2 text-xs text-muted-foreground" data-testid="doc-request-link-preview-hint">
                      {t('upload_link_preview_hint')}
                    </p>
                  )}
                </div>
              )}
            </SheetBody>
            <SheetFooter>
              <Button type="button" variant="outline" disabled={isPending} onClick={() => handleOpenChange(false)} className="min-h-11">{t('cancel')}</Button>
              <Button type="button" onClick={() => createRequest()} disabled={!recipientName.trim() || isPending} className="min-h-11">
                {isPending ? t('sending') : shouldGenerateLink ? t('create_request_and_link') : t('send_request')}
              </Button>
            </SheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
