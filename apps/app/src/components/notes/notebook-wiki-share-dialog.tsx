// SPDX-License-Identifier: AGPL-3.0-only
// Notebook Share-to-Wiki dialog for shared ('org') notebooks (Wave 34D Slice 2, Refs #10692).
// Strictly limited to shared org notebooks: creates 256-bit capability links (/-/wiki#<token>)
// with optional expiry and 6-digit email OTP, shows the raw URL once to copy, lists existing links
// with 1-click revoke, and exposes an optional advisorSlot for Wave 34D Slice 3.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import {
  NOTEBOOK_SHARE_EMAILS_MAX,
  vietnamToday,
  type NotebookShareLinkCreated,
  type NotebookShareLinkItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { isSameOrgContext } from '../../lib/notes-cache-guard.ts';
import {
  buildPublicWikiShareUrl,
  parseWikiShareAllowedEmailsInput,
} from '../../lib/note-wiki-share.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

export type NotebookWikiExpiryPreset = 'none' | '7' | '30' | '90';

export interface NotebookWikiShareDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  notebookId: string;
  notebookName: string;
  notebookVisibility: 'private' | 'org';
  /** Extension mount slot for Wave 34D Slice 3 Wiki Freshness Auditor. */
  advisorSlot?: ReactNode | undefined;
  /** Optional overrides for deterministic unit tests. */
  linksOverride?: readonly NotebookShareLinkItem[] | undefined;
  onCreateOverride?:
    | ((input: {
        notebookId: string;
        requireOtp: boolean;
        allowedEmails: string[] | null;
        expiresInDays: number | null;
      }) => Promise<NotebookShareLinkCreated>)
    | undefined;
  onRevokeOverride?: ((input: { shareLinkId: string }) => Promise<void>) | undefined;
}

export function NotebookWikiShareDialog({
  open,
  onOpenChange,
  slug,
  notebookId,
  notebookName,
  notebookVisibility,
  advisorSlot,
  linksOverride,
  onCreateOverride,
  onRevokeOverride,
}: NotebookWikiShareDialogProps) {
  const t = useTranslations('notes');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));
  const isShared = notebookVisibility === 'org';
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const activeNotebookIdRef = useRef(notebookId);
  activeNotebookIdRef.current = notebookId;

  const [expiryPreset, setExpiryPreset] = useState<NotebookWikiExpiryPreset>('30');
  const [requireOtp, setRequireOtp] = useState(false);
  const [allowedEmailsRaw, setAllowedEmailsRaw] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [createdLink, setCreatedLink] = useState<{ id: string; url: string } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCreatedLink(null);
    setCopied(false);
    setFormError(null);
    setAllowedEmailsRaw('');
    setRequireOtp(false);
    setExpiryPreset('30');
  }, [slug, notebookId]);

  const listQuery = useQuery({
    ...orpc.notes.wikiLinks.list.queryOptions({
      input: { notebookId },
    }),
    enabled: open && isShared && linksOverride === undefined,
  });

  const links = linksOverride ?? listQuery.data ?? [];

  const createMutation = useMutation({
    onMutate: () => ({
      originSlug: slug,
      originNotebookId: notebookId,
      originEpoch: getCacheEpoch(queryClient),
    }),
    mutationFn: async () => {
      const originSlug = slug;
      setFormError(null);
      const parsedEmails = requireOtp
        ? parseWikiShareAllowedEmailsInput(allowedEmailsRaw)
        : ({ ok: true, emails: null } as const);
      if (!parsedEmails.ok) {
        throw new Error(
          parsedEmails.reason === 'tooMany'
            ? t('wikiShare.emailsTooMany', { max: NOTEBOOK_SHARE_EMAILS_MAX })
            : t('wikiShare.emailsInvalid'),
        );
      }
      const expiresInDays = expiryPreset === 'none' ? null : Number(expiryPreset);
      const payload = {
        notebookId,
        requireOtp,
        allowedEmails: parsedEmails.emails,
        expiresInDays,
      };
      return onCreateOverride
        ? await onCreateOverride(payload)
        : await clientForOrg(originSlug).notes.wikiLinks.create(payload);
    },
    onSuccess: (created, _vars, ctx) => {
      if (
        !ctx ||
        !isSameOrgContext(ctx.originSlug, activeSlugRef) ||
        activeNotebookIdRef.current !== ctx.originNotebookId ||
        getCacheEpoch(queryClient) !== ctx.originEpoch
      ) {
        return;
      }
      const origin = typeof window === 'undefined' ? '' : window.location.origin;
      setCreatedLink({
        id: created.link.id,
        url: buildPublicWikiShareUrl(origin, created.token),
      });
      setCopied(false);
      setAllowedEmailsRaw('');
      toast(t('wikiShare.createdToast'));
      if (linksOverride === undefined) {
        void queryClient.invalidateQueries({
          queryKey: orpc.notes.wikiLinks.key(),
        });
      }
    },
    onError: (err, _vars, ctx) => {
      if (
        !ctx ||
        !isSameOrgContext(ctx.originSlug, activeSlugRef) ||
        activeNotebookIdRef.current !== ctx.originNotebookId ||
        getCacheEpoch(queryClient) !== ctx.originEpoch
      ) {
        return;
      }
      setFormError(err instanceof Error && !('code' in err) ? err.message : errorMessage(err));
    },
  });

  const revokeMutation = useMutation({
    onMutate: () => ({
      originSlug: slug,
      originNotebookId: notebookId,
      originEpoch: getCacheEpoch(queryClient),
    }),
    mutationFn: async (shareLinkId: string) => {
      const originSlug = slug;
      if (onRevokeOverride) {
        await onRevokeOverride({ shareLinkId });
      } else {
        await clientForOrg(originSlug).notes.wikiLinks.revoke({ shareLinkId });
      }
      return shareLinkId;
    },
    onSuccess: (revokedId, _vars, ctx) => {
      if (
        !ctx ||
        !isSameOrgContext(ctx.originSlug, activeSlugRef) ||
        activeNotebookIdRef.current !== ctx.originNotebookId ||
        getCacheEpoch(queryClient) !== ctx.originEpoch
      ) {
        return;
      }
      setCreatedLink((prev) => (prev?.id === revokedId ? null : prev));
      setCopied(false);
      toast(t('wikiShare.revokedToast'));
      if (linksOverride === undefined) {
        void queryClient.invalidateQueries({
          queryKey: orpc.notes.wikiLinks.key(),
        });
      }
    },
  });

  const handleCopy = async () => {
    if (!createdLink) return;
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(createdLink.url);
      setCopied(true);
      toast(t('wikiShare.copiedToast'));
    } catch {
      toast(t('wikiShare.copyFailed'));
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setCreatedLink(null);
          setCopied(false);
          setFormError(null);
        }
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-w-lg"
        closeLabel={tCommon('close')}
        data-testid="notebook-wiki-share-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {t('wikiShare.title')} ({notebookName})
          </DialogTitle>
          <DialogDescription>{t('wikiShare.description')}</DialogDescription>
        </DialogHeader>

        {advisorSlot && (
          <div data-testid="notebook-wiki-share-advisor-slot">{advisorSlot}</div>
        )}

        {!isShared ? (
          <div
            role="note"
            data-testid="notebook-wiki-share-private-blocked"
            className="rounded-md border border-border bg-muted/40 p-4 text-sm text-foreground"
          >
            {t('wikiShare.privateBlocked')}
          </div>
        ) : (
          <div className="space-y-5">
            {createdLink && (
              <div
                role="status"
                data-testid="notebook-wiki-share-created-banner"
                className="space-y-2.5 rounded-md border border-primary/40 bg-primary/5 p-3.5"
              >
                <p className="text-xs font-medium text-foreground">{t('wikiShare.copyOnceHint')}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    readOnly
                    value={createdLink.url}
                    aria-label={t('wikiShare.urlLabel')}
                    className="min-h-11 flex-1 font-mono text-xs md:min-h-9"
                    data-testid="notebook-wiki-share-created-url"
                  />
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void handleCopy()}
                    className="min-h-11 shrink-0 md:min-h-9"
                    data-testid="notebook-wiki-share-copy-btn"
                  >
                    {copied ? t('wikiShare.copied') : t('wikiShare.copy')}
                  </Button>
                </div>
              </div>
            )}

            <form
              className="space-y-3.5"
              onSubmit={(e) => {
                e.preventDefault();
                createMutation.mutate();
              }}
              data-testid="notebook-wiki-share-create-form"
            >
              <div className="space-y-1.5">
                <Label htmlFor="notebook-wiki-share-expiry">{t('wikiShare.expiryLabel')}</Label>
                <NativeSelect
                  id="notebook-wiki-share-expiry"
                  value={expiryPreset}
                  onChange={(e) => setExpiryPreset(e.target.value as NotebookWikiExpiryPreset)}
                  className="min-h-11 md:min-h-9"
                  data-testid="notebook-wiki-share-expiry-select"
                >
                  <NativeSelectOption value="7">{t('wikiShare.expiry7d')}</NativeSelectOption>
                  <NativeSelectOption value="30">{t('wikiShare.expiry30d')}</NativeSelectOption>
                  <NativeSelectOption value="90">{t('wikiShare.expiry90d')}</NativeSelectOption>
                  <NativeSelectOption value="none">{t('wikiShare.expiryNone')}</NativeSelectOption>
                </NativeSelect>
              </div>

              <label className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-md border border-border px-3 py-2.5 text-sm">
                <Checkbox
                  checked={requireOtp}
                  onCheckedChange={(checked) => setRequireOtp(checked === true)}
                  data-testid="notebook-wiki-share-otp-checkbox"
                />
                <span className="space-y-0.5">
                  <span className="block font-medium text-foreground">{t('wikiShare.requireOtpLabel')}</span>
                  <span className="block text-xs text-muted-foreground">{t('wikiShare.requireOtpHint')}</span>
                </span>
              </label>

              {requireOtp && (
                <div className="space-y-1.5">
                  <Label htmlFor="notebook-wiki-share-allowed-emails">{t('wikiShare.allowedEmailsLabel')}</Label>
                  <Textarea
                    id="notebook-wiki-share-allowed-emails"
                    rows={2}
                    value={allowedEmailsRaw}
                    onChange={(e) => setAllowedEmailsRaw(e.target.value)}
                    placeholder={t('wikiShare.allowedEmailsPlaceholder')}
                    data-testid="notebook-wiki-share-allowed-emails-input"
                  />
                  <p className="text-xs text-muted-foreground">
                    {t('wikiShare.allowedEmailsHint', { max: NOTEBOOK_SHARE_EMAILS_MAX })}
                  </p>
                </div>
              )}

              {formError && <ErrorText>{formError}</ErrorText>}

              <Button
                type="submit"
                loading={createMutation.isPending}
                disabled={createMutation.isPending}
                className="min-h-11 w-full md:min-h-9"
                data-testid="notebook-wiki-share-create-btn"
              >
                {t('wikiShare.createButton')}
              </Button>
            </form>

            <div className="space-y-2 border-t border-border pt-4">
              <h3 className="text-xs font-semibold text-muted-foreground">
                {t('wikiShare.linksHeading')}
              </h3>
              {listQuery.isPending && linksOverride === undefined ? (
                <Skeleton className="h-12 w-full" />
              ) : listQuery.isError && linksOverride === undefined ? (
                <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
              ) : links.length === 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="notebook-wiki-share-empty">
                  {t('wikiShare.empty')}
                </p>
              ) : (
                <ul className="space-y-2" data-testid="notebook-wiki-share-list">
                  {links.map((item) => (
                    <li
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2.5 text-xs"
                      data-testid={`notebook-wiki-share-item-${item.id}`}
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={item.active ? 'default' : 'outline'}>
                            {item.revokedAt
                              ? t('wikiShare.statusRevoked')
                              : item.active
                                ? t('wikiShare.statusActive')
                                : t('wikiShare.statusExpired')}
                          </Badge>
                          {item.requireOtp && (
                            <Badge variant="secondary">
                              {item.allowedEmails && item.allowedEmails.length > 0
                                ? t('wikiShare.otpAllowlistBadge', { count: item.allowedEmails.length })
                                : t('wikiShare.otpBadge')}
                            </Badge>
                          )}
                        </div>
                        <p className="text-muted-foreground">
                          {t('wikiShare.createdOn', { date: formatDay(item.createdAt) })}
                          {item.expiresAt
                            ? ` · ${t('wikiShare.expiresOn', { date: formatDay(item.expiresAt) })}`
                            : ` · ${t('wikiShare.noExpiry')}`}
                        </p>
                      </div>
                      {item.active && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={revokeMutation.isPending}
                          onClick={() => revokeMutation.mutate(item.id)}
                          className="min-h-11 shrink-0 md:min-h-8"
                          data-testid={`notebook-wiki-share-revoke-${item.id}`}
                        >
                          {t('wikiShare.revokeButton')}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {revokeMutation.error && <ErrorText>{errorMessage(revokeMutation.error)}</ErrorText>}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
