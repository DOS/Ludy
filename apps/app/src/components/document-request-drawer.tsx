// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslations } from 'use-intl';
import {
  isGlobalPack,
  vietnamToday,
  type BankLine,
  type DocumentRequestCreateResult,
  type LocalizationPack,
} from '@ludy/kernel-contract';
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
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { DateInput } from './date-input.tsx';

export type DocumentRequestDrawerChannel = 'zalo_copy' | 'link';

export interface CreatedUploadLink {
  url: string;
  expiresAt: string | null;
}

export function defaultDocumentRequestDrawerChannel(isGlobalOrg: boolean): DocumentRequestDrawerChannel {
  return isGlobalOrg ? 'link' : 'zalo_copy';
}

interface OrgDetailShape {
  slug?: string | undefined;
  baseCurrency?: string | undefined;
  localizationPack?: LocalizationPack | null | undefined;
  countryCode?: string | undefined;
}

function safeOrgQueryOptions(): UseQueryOptions<OrgDetailShape | undefined> {
  try {
    const raw =
      typeof orpc?.org?.get?.queryOptions === 'function' ? orpc.org.get.queryOptions() : null;
    if (raw && typeof raw === 'object' && Array.isArray((raw as { queryKey?: unknown }).queryKey)) {
      return raw as UseQueryOptions<OrgDetailShape | undefined>;
    }
  } catch {
    // Fallback when rendered under minimal test mocks without orpc.org.get.queryOptions.
  }
  return {
    queryKey: ['org', 'get'] as const,
    queryFn: async (): Promise<OrgDetailShape | undefined> => undefined,
    enabled: false,
  };
}

export function DocumentRequestDrawer({
  slug,
  bankLines,
  legalEntityId,
  open,
  onOpenChange,
  drawerId,
  finalFocus,
  initialCreatedLink,
  initialRecipientName,
  initialNote,
  isGlobalPack: isGlobalPackProp,
  bookCurrency: bookCurrencyProp,
  onCreated,
}: {
  slug?: string | undefined;
  bankLines: readonly BankLine[];
  legalEntityId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  drawerId?: string | undefined;
  finalFocus?: ComponentProps<typeof SheetContent>['finalFocus'] | undefined;
  initialCreatedLink?: CreatedUploadLink | null | undefined;
  initialRecipientName?: string | undefined;
  initialNote?: string | undefined;
  isGlobalPack?: boolean | undefined;
  bookCurrency?: string | undefined;
  onCreated?: ((result: DocumentRequestCreateResult) => void) | undefined;
}) {
  const t = useTranslations('bank');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const contextCurrency = useOrgCurrency();

  const orgQuery = useQuery<OrgDetailShape | undefined>(safeOrgQueryOptions());
  const orgData = orgQuery.data;
  // Fail-closed org slug guard when slug is supplied: never leak stale cached Global/VN pack or currency across an org switch.
  const orgMismatchedSlug = Boolean(slug && orgData?.slug && orgData.slug !== slug);
  const orgMatchesSlug = slug ? Boolean(orgData?.slug === slug) : Boolean(orgData);
  const orgBlocked = Boolean(slug && !orgMatchesSlug);

  const isGlobalOrg =
    isGlobalPackProp !== undefined
      ? isGlobalPackProp && !orgBlocked
      : orgMatchesSlug && isGlobalPack(orgData);

  const effectiveBookCurrency = orgBlocked
    ? 'VND'
    : normalizeOrgCurrency(
        bookCurrencyProp ??
          (orgMatchesSlug && orgData?.baseCurrency ? orgData.baseCurrency : contextCurrency),
      );

  const defaultChannel = defaultDocumentRequestDrawerChannel(isGlobalOrg);

  const [recipientName, setRecipientName] = useState(() => initialRecipientName ?? '');
  const [channel, setChannel] = useState<DocumentRequestDrawerChannel>(() => defaultChannel);
  const [includeUploadLink, setIncludeUploadLink] = useState(true);
  const [dueDate, setDueDate] = useState<string | undefined>();
  const [note, setNote] = useState(() => initialNote ?? '');

  const [createdLink, setCreatedLink] = useState<CreatedUploadLink | null>(initialCreatedLink ?? null);
  const [copiedMessage, setCopiedMessage] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const prevOpenRef = useRef(open);
  const prevScopeRef = useRef(`${slug ?? ''}:${legalEntityId}`);
  const defaultChannelRef = useRef(defaultChannel);
  defaultChannelRef.current = defaultChannel;
  const initialValuesRef = useRef({ initialRecipientName, initialNote, initialCreatedLink });
  initialValuesRef.current = { initialRecipientName, initialNote, initialCreatedLink };
  const userPickedChannelRef = useRef(false);
  const copyMessageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyLinkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopyTimers = () => {
    if (copyMessageTimerRef.current) {
      clearTimeout(copyMessageTimerRef.current);
      copyMessageTimerRef.current = null;
    }
    if (copyLinkTimerRef.current) {
      clearTimeout(copyLinkTimerRef.current);
      copyLinkTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      clearCopyTimers();
    };
  }, []);

  // Reset form state strictly on tenant or legal-entity switch so org query resolution never wipes typed drafts or created links.
  useEffect(() => {
    const nextScope = `${slug ?? ''}:${legalEntityId}`;
    if (prevScopeRef.current === nextScope) return;
    prevScopeRef.current = nextScope;
    clearCopyTimers();
    userPickedChannelRef.current = false;
    setRecipientName(initialValuesRef.current.initialRecipientName ?? '');
    setChannel(defaultChannelRef.current);
    setIncludeUploadLink(true);
    setNote(initialValuesRef.current.initialNote ?? '');
    setDueDate(undefined);
    setCreatedLink(initialValuesRef.current.initialCreatedLink ?? null);
    setCopiedLink(false);
    setCopiedMessage(false);
  }, [slug, legalEntityId]);

  useEffect(() => {
    if (open && !prevOpenRef.current) {
      clearCopyTimers();
      userPickedChannelRef.current = false;
      setRecipientName(initialValuesRef.current.initialRecipientName ?? '');
      setChannel(defaultChannelRef.current);
      setIncludeUploadLink(true);
      setNote(initialValuesRef.current.initialNote ?? '');
      setDueDate(undefined);
      setCreatedLink(initialValuesRef.current.initialCreatedLink ?? null);
      setCopiedLink(false);
      setCopiedMessage(false);
    }
    prevOpenRef.current = open;
  }, [open]);

  // If org pack resolves while the drawer is open and the user hasn't picked a channel manually, sync to the org default.
  useEffect(() => {
    if (!userPickedChannelRef.current) {
      setChannel(defaultChannel);
    }
  }, [defaultChannel]);

  const shouldGenerateLink = channel === 'link' || includeUploadLink;

  const { mutate: createRequest, isPending } = useMutation({
    mutationFn: async (): Promise<DocumentRequestCreateResult> => {
      if (orgBlocked || orgMismatchedSlug) {
        throw new Error(t('document_request_failed'));
      }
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
        setCopiedMessage(false);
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
      clearCopyTimers();
      setCreatedLink(null);
      setCopiedLink(false);
      setCopiedMessage(false);
    }
    onOpenChange(next);
  };

  const formatMessage = (maxLines?: number, uploadUrl?: string) => {
    const shown = maxLines !== undefined ? bankLines.slice(0, maxLines) : bankLines;
    const parts: string[] = [t('document_request_message_header')];
    if (note.trim()) parts.push(note.trim());
    const linesText = [
      t('document_request_message_lines_heading'),
      ...shown.map((l) => `- ${f.date(l.date)}: ${f.money(l.amount, effectiveBookCurrency)} - ${l.description}`),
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

  const handleCopyMessage = async () => {
    const text = `${formatMessage(undefined, createdLink?.url)}\n`;
    const ok = await copyText(text, { clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined });
    if (ok) {
      setCopiedMessage(true);
      if (copyMessageTimerRef.current) clearTimeout(copyMessageTimerRef.current);
      copyMessageTimerRef.current = setTimeout(() => setCopiedMessage(false), 2000);
    } else {
      toast(tCommon('copy_failed'), 'error');
    }
  };

  const handleCopyLink = async () => {
    if (!createdLink) return;
    const ok = await copyText(createdLink.url, { clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined });
    if (ok) {
      setCopiedLink(true);
      if (copyLinkTimerRef.current) clearTimeout(copyLinkTimerRef.current);
      copyLinkTimerRef.current = setTimeout(() => setCopiedLink(false), 2000);
    } else {
      toast(tCommon('copy_failed'), 'error');
    }
  };

  const formatExpiresDate = (iso: string): string => {
    const ymd = isGlobalOrg ? iso.slice(0, 10) : vietnamToday(new Date(iso));
    return f.date(ymd);
  };

  const copyChannelLabel = isGlobalOrg
    ? t('document_request_channel_copy_message')
    : t('channel_zalo_copy');
  const previewHeading = isGlobalOrg
    ? t('document_request_preview_message')
    : t('preview_zalo');
  const previewWithLinkHeading = isGlobalOrg
    ? t('document_request_preview_message_with_link')
    : t('preview_zalo_with_link');
  const copyMessageButtonLabel = isGlobalOrg
    ? t('document_request_copy_message')
    : t('copy');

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
                      {t('upload_link_expires', { date: formatExpiresDate(createdLink.expiresAt) })}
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
                  <Button type="button" onClick={() => void handleCopyLink()} className="min-h-11 shrink-0 focus-visible:ring-2">
                    {copiedLink ? <ProjectIcon name="check" className="mr-2 h-4 w-4" aria-hidden="true" /> : <ProjectIcon name="template" className="mr-2 h-4 w-4" aria-hidden="true" />}
                    {copiedLink ? t('copied') : t('copy_upload_link')}
                  </Button>
                </div>
              </div>

              {bankLines.length > 0 && (
                <div className="rounded-md border border-border bg-muted/30 p-4">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-foreground">{previewWithLinkHeading}</span>
                    <Button type="button" variant="outline" size="sm" onClick={() => void handleCopyMessage()} className="min-h-11 focus-visible:ring-2">
                      {copiedMessage ? <ProjectIcon name="check" className="mr-2 h-4 w-4" aria-hidden="true" /> : <ProjectIcon name="template" className="mr-2 h-4 w-4" aria-hidden="true" />}
                      {copiedMessage ? t('copied') : t('copy_zalo_with_link')}
                    </Button>
                  </div>
                  <div className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                    {formatMessage(3, createdLink.url)}
                  </div>
                </div>
              )}
            </SheetBody>
            <SheetFooter>
              <Button type="button" onClick={() => handleOpenChange(false)} className="min-h-11 focus-visible:ring-2">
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
                    userPickedChannelRef.current = true;
                    setChannel(next);
                    if (next === 'link') setIncludeUploadLink(true);
                  }}
                  className="min-h-11"
                >
                  {isGlobalOrg ? (
                    <>
                      <NativeSelectOption value="link">{t('channel_link')}</NativeSelectOption>
                      <NativeSelectOption value="zalo_copy">{copyChannelLabel}</NativeSelectOption>
                    </>
                  ) : (
                    <>
                      <NativeSelectOption value="zalo_copy">{copyChannelLabel}</NativeSelectOption>
                      <NativeSelectOption value="link">{t('channel_link')}</NativeSelectOption>
                    </>
                  )}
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
                    <span className="text-sm font-medium text-foreground">{previewHeading}</span>
                    <Button type="button" variant="outline" size="sm" onClick={() => void handleCopyMessage()} className="min-h-11 focus-visible:ring-2">
                      {copiedMessage ? <ProjectIcon name="check" className="mr-2 h-4 w-4" aria-hidden="true" /> : <ProjectIcon name="template" className="mr-2 h-4 w-4" aria-hidden="true" />}
                      {copiedMessage ? t('copied') : copyMessageButtonLabel}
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
              <Button type="button" variant="outline" disabled={isPending} onClick={() => handleOpenChange(false)} className="min-h-11 focus-visible:ring-2">{t('cancel')}</Button>
              <Button type="button" onClick={() => createRequest()} disabled={!recipientName.trim() || isPending || orgBlocked} className="min-h-11 focus-visible:ring-2">
                {isPending ? t('sending') : shouldGenerateLink ? t('create_request_and_link') : t('send_request')}
              </Button>
            </SheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
