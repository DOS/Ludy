// SPDX-License-Identifier: AGPL-3.0-only
// Public Read-Only Share-to-Web Note Link dialog (Wave 17A Slice 2, Refs #8344, Refs #8337).
// Strictly limited to shared org notes (visibility === 'org'): explains why private notes cannot be shared publicly,
// creates 256-bit capability links with optional expiry & 6-digit email OTP, shows the raw URL once to copy,
// and lists active/revoked links with 1-click revoke.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { vietnamToday, type NoteShareLinkCreated, type NoteShareLinkItem } from '@ludy/kernel-contract';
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
import { useFormat } from '../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { buildPublicNoteShareUrl, parseNoteShareAllowedEmailsInput } from '../lib/note-share.ts';
import { toast } from '../lib/toast.ts';
import { canNativeShare, shareOrCopy } from '../lib/web-share.ts';
import { ErrorText } from './ui.tsx';

function ShareIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-4 shrink-0"
    >
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <path d="m8.59 13.51 6.83 3.98" />
      <path d="m15.41 6.51-6.82 3.98" />
    </svg>
  );
}

export type NoteShareExpiryPreset = 'none' | '7' | '30' | '90';

export interface NoteShareDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  noteId: string;
  noteVisibility: 'private' | 'org';
  /** Optional overrides for deterministic unit tests. */
  linksOverride?: readonly NoteShareLinkItem[] | undefined;
  onCreateOverride?: (input: {
    noteId: string;
    requireOtp: boolean;
    allowedEmails: string[] | null;
    expiresInDays: number | null;
  }) => Promise<NoteShareLinkCreated>;
  onRevokeOverride?: (input: { shareLinkId: string }) => Promise<void>;
}

export function NoteShareDialog({
  open,
  onOpenChange,
  slug,
  noteId,
  noteVisibility,
  linksOverride,
  onCreateOverride,
  onRevokeOverride,
}: NoteShareDialogProps) {
  const t = useTranslations('notes');
  const tCommon = useTranslations('common');
  const isEn = useLocale() === 'en';
  const f = useFormat();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));
  const isShared = noteVisibility === 'org';

  const [expiryPreset, setExpiryPreset] = useState<NoteShareExpiryPreset>('30');
  const [requireOtp, setRequireOtp] = useState(false);
  const [allowedEmailsRaw, setAllowedEmailsRaw] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const listQuery = useQuery({
    ...orpc.notes.shareLinks.list.queryOptions({
      input: { noteId },
    }),
    enabled: open && isShared && linksOverride === undefined,
  });

  const links = linksOverride ?? listQuery.data ?? [];

  const createMutation = useMutation({
    mutationFn: async () => {
      setFormError(null);
      const parsedEmails = requireOtp
        ? parseNoteShareAllowedEmailsInput(allowedEmailsRaw)
        : ({ ok: true, emails: null } as const);
      if (!parsedEmails.ok) {
        throw new Error(
          parsedEmails.reason === 'tooMany'
            ? t('publicShare.emailsTooMany')
            : t('publicShare.emailsInvalid'),
        );
      }
      const expiresInDays = expiryPreset === 'none' ? null : Number(expiryPreset);
      const payload = {
        noteId,
        requireOtp,
        allowedEmails: parsedEmails.emails,
        expiresInDays,
      };
      if (onCreateOverride) {
        return onCreateOverride(payload);
      }
      return clientForOrg(slug).notes.shareLinks.create(payload);
    },
    onSuccess: (res) => {
      const origin = typeof window === 'undefined' ? '' : window.location.origin;
      setCreatedUrl(buildPublicNoteShareUrl(origin, res.token));
      setCopied(false);
      setAllowedEmailsRaw('');
      toast(t('publicShare.createdToast'));
      if (linksOverride === undefined) {
        void queryClient.invalidateQueries({
          queryKey: orpc.notes.shareLinks.key(),
        });
      }
    },
    onError: (err) => {
      setFormError(err instanceof Error && !('code' in err) ? err.message : errorMessage(err));
    },
  });

  const revokeMutation = useMutation({
    mutationFn: async (shareLinkId: string) => {
      if (onRevokeOverride) {
        await onRevokeOverride({ shareLinkId });
        return;
      }
      await clientForOrg(slug).notes.shareLinks.revoke({ shareLinkId });
    },
    onSuccess: () => {
      toast(t('publicShare.revokedToast'));
      if (linksOverride === undefined) {
        void queryClient.invalidateQueries({
          queryKey: orpc.notes.shareLinks.key(),
        });
      }
    },
  });

  const handleCopy = async () => {
    if (!createdUrl) return;
    try {
      await navigator.clipboard.writeText(createdUrl);
      setCopied(true);
      toast(t('publicShare.copiedToast'));
    } catch {
      toast(t('publicShare.copyFailed'));
    }
  };

  const sharePayload = createdUrl ? { title: t('publicShare.title'), url: createdUrl } : undefined;
  const showNativeShare = sharePayload !== undefined && canNativeShare(sharePayload);

  const handleNativeShare = async () => {
    if (!sharePayload) return;
    const result = await shareOrCopy(sharePayload);
    if (result.outcome === 'copied') {
      setCopied(true);
      toast(t('publicShare.copiedToast'));
    } else if (result.outcome === 'failed' || result.outcome === 'invalid') {
      toast(t('publicShare.copyFailed'), 'error');
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setCreatedUrl(null);
          setCopied(false);
          setFormError(null);
        }
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-w-lg"
        closeLabel={tCommon('close')}
        data-testid="note-share-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('publicShare.title')}</DialogTitle>
          <DialogDescription>{t('publicShare.description')}</DialogDescription>
        </DialogHeader>

        {!isShared ? (
          <div
            role="note"
            data-testid="note-share-private-blocked"
            className="rounded-md border border-border bg-muted/40 p-4 text-sm text-foreground"
          >
            {t('publicShare.privateBlocked')}
          </div>
        ) : (
          <div className="space-y-5">
            {createdUrl && (
              <div
                role="status"
                data-testid="note-share-created-banner"
                className="space-y-2.5 rounded-md border border-primary/40 bg-primary/5 p-3.5"
              >
                <p className="text-xs font-medium text-foreground">{t('publicShare.copyOnceHint')}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    readOnly
                    value={createdUrl}
                    aria-label={t('publicShare.urlLabel')}
                    className="min-h-11 flex-1 font-mono text-xs md:min-h-9"
                    data-testid="note-share-created-url"
                  />
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void handleCopy()}
                    className="min-h-11 shrink-0 md:min-h-9"
                    data-testid="note-share-copy-btn"
                  >
                    {copied ? t('publicShare.copied') : t('publicShare.copy')}
                  </Button>
                  {showNativeShare && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void handleNativeShare()}
                      aria-label={isEn ? 'Share note link' : 'Chia sẻ liên kết ghi chú'}
                      className="min-h-11 shrink-0 md:min-h-9"
                      data-testid="note-share-native-share-btn"
                    >
                      <ShareIcon />
                      {isEn ? 'Share' : 'Chia sẻ'}
                    </Button>
                  )}
                </div>
              </div>
            )}

            <form
              className="space-y-3.5"
              onSubmit={(e) => {
                e.preventDefault();
                createMutation.mutate();
              }}
              data-testid="note-share-create-form"
            >
              <div className="space-y-1.5">
                <Label htmlFor="note-share-expiry">{t('publicShare.expiryLabel')}</Label>
                <NativeSelect
                  id="note-share-expiry"
                  value={expiryPreset}
                  onChange={(e) => setExpiryPreset(e.target.value as NoteShareExpiryPreset)}
                  className="min-h-11 md:min-h-9"
                  data-testid="note-share-expiry-select"
                >
                  <NativeSelectOption value="7">{t('publicShare.expiry7d')}</NativeSelectOption>
                  <NativeSelectOption value="30">{t('publicShare.expiry30d')}</NativeSelectOption>
                  <NativeSelectOption value="90">{t('publicShare.expiry90d')}</NativeSelectOption>
                  <NativeSelectOption value="none">{t('publicShare.expiryNone')}</NativeSelectOption>
                </NativeSelect>
              </div>

              <label className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-md border border-border px-3 py-2.5 text-sm">
                <Checkbox
                  checked={requireOtp}
                  onCheckedChange={(checked) => setRequireOtp(checked === true)}
                  data-testid="note-share-otp-checkbox"
                />
                <span className="space-y-0.5">
                  <span className="block font-medium text-foreground">{t('publicShare.requireOtpLabel')}</span>
                  <span className="block text-xs text-muted-foreground">{t('publicShare.requireOtpHint')}</span>
                </span>
              </label>

              {requireOtp && (
                <div className="space-y-1.5">
                  <Label htmlFor="note-share-allowed-emails">{t('publicShare.allowedEmailsLabel')}</Label>
                  <Textarea
                    id="note-share-allowed-emails"
                    rows={2}
                    value={allowedEmailsRaw}
                    onChange={(e) => setAllowedEmailsRaw(e.target.value)}
                    placeholder={t('publicShare.allowedEmailsPlaceholder')}
                    data-testid="note-share-allowed-emails-input"
                  />
                  <p className="text-xs text-muted-foreground">{t('publicShare.allowedEmailsHint')}</p>
                </div>
              )}

              {formError && <ErrorText>{formError}</ErrorText>}

              <Button
                type="submit"
                loading={createMutation.isPending}
                disabled={createMutation.isPending}
                className="min-h-11 w-full md:min-h-9"
                data-testid="note-share-create-btn"
              >
                {t('publicShare.createButton')}
              </Button>
            </form>

            <div className="space-y-2 border-t border-border pt-4">
              <h3 className="text-xs font-semibold text-muted-foreground">
                {t('publicShare.linksHeading')}
              </h3>
              {listQuery.isPending && linksOverride === undefined ? (
                <Skeleton className="h-12 w-full" />
              ) : listQuery.isError && linksOverride === undefined ? (
                <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
              ) : links.length === 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="note-share-empty">
                  {t('publicShare.empty')}
                </p>
              ) : (
                <ul className="space-y-2" data-testid="note-share-list">
                  {links.map((item) => (
                    <li
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2.5 text-xs"
                      data-testid={`note-share-item-${item.id}`}
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={item.active ? 'default' : 'outline'}>
                            {item.revokedAt
                              ? t('publicShare.statusRevoked')
                              : item.active
                                ? t('publicShare.statusActive')
                                : t('publicShare.statusExpired')}
                          </Badge>
                          {item.requireOtp && (
                            <Badge variant="secondary">
                              {item.allowedEmails && item.allowedEmails.length > 0
                                ? t('publicShare.otpAllowlistBadge', { count: String(item.allowedEmails.length) })
                                : t('publicShare.otpBadge')}
                            </Badge>
                          )}
                        </div>
                        <p className="text-muted-foreground">
                          {t('publicShare.createdOn', { date: formatDay(item.createdAt) })}
                          {item.expiresAt
                            ? ` · ${t('publicShare.expiresOn', { date: formatDay(item.expiresAt) })}`
                            : ` · ${t('publicShare.noExpiry')}`}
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
                          data-testid={`note-share-revoke-${item.id}`}
                        >
                          {t('publicShare.revokeButton')}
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
