// SPDX-License-Identifier: AGPL-3.0-only
// Manage per-project shareable public intake form links dialog (#8342, Wave 17F Slice 1).
// Displays copy-once 256-bit capability URLs (/-/intake/:token), expiry selector, allowlisted fields toggles,
// and live/expired/revoked list with revocation confirmation.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  PROJECT_INTAKE_DESCRIPTION_MAX,
  PROJECT_INTAKE_TITLE_MAX,
  vietnamToday,
  type ProjectIntakeFormItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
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
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { Empty, ErrorText, ListSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { copyText } from '../lib/minutes-link.ts';
import { intakeShareUrl } from '../lib/project-portal.ts';
import { toast } from '../lib/toast.ts';

function formStateVariant(state: ProjectIntakeFormItem['state']): 'default' | 'secondary' | 'destructive' {
  if (state === 'live') return 'default';
  if (state === 'revoked') return 'destructive';
  return 'secondary';
}

export function ProjectIntakeFormsDialog({
  open,
  onOpenChange,
  projectId,
  canWrite,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  canWrite: boolean;
}) {
  const t = useTranslations('projects.intake.admin');
  const tc = useTranslations('common');
  const f = useFormat();
  const queryClient = useQueryClient();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [expiryOption, setExpiryOption] = useState<'none' | '7' | '30' | '90'>('30');
  const [allowDescription, setAllowDescription] = useState(true);
  const [allowPriority, setAllowPriority] = useState(true);
  const [allowName, setAllowName] = useState(true);
  const [allowContact, setAllowContact] = useState(true);

  const [createdBanner, setCreatedBanner] = useState<{ title: string; url: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ProjectIntakeFormItem | null>(null);

  const listQuery = useQuery({
    ...orpc.projects.intakeForms.list.queryOptions({ input: { projectId } }),
    enabled: open && projectId.length > 0,
    retry: false,
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({
      queryKey: orpc.projects.intakeForms.list.queryOptions({ input: { projectId } }).queryKey,
    });
  };

  const createMutation = useMutation(
    orpc.projects.intakeForms.create.mutationOptions({
      onSuccess: (res) => {
        invalidate();
        const origin = typeof window !== 'undefined' ? window.location.origin : '';
        setCreatedBanner({
          title: res.form.title,
          url: intakeShareUrl(origin, res.intakePath),
        });
        setCopied(false);
        setTitle('');
        setDescription('');
        toast(t('createdToast'), 'success');
      },
    }),
  );

  const revokeMutation = useMutation(
    orpc.projects.intakeForms.revoke.mutationOptions({
      onSuccess: () => {
        invalidate();
        setRevokeTarget(null);
        toast(t('revokedToast'), 'success');
      },
    }),
  );

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    const expiresInDays = expiryOption === 'none' ? null : Number(expiryOption);
    createMutation.mutate({
      projectId,
      title: title.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      allowedFields: {
        description: allowDescription,
        priority: allowPriority,
        submitterName: allowName,
        submitterContact: allowContact,
      },
      expiresInDays,
    });
  };

  const handleCopyUrl = async () => {
    if (!createdBanner) return;
    const ok = await copyText(createdBanner.url, {
      clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
      execCopy: () => {
        const el = urlInputRef.current;
        if (!el) return false;
        el.focus();
        el.select();
        return document.execCommand('copy');
      },
    });
    if (ok) {
      setCopied(true);
      toast(t('copiedToast'), 'success');
    }
  };

  const forms = listQuery.data?.forms ?? [];
  const effectiveCanWrite = canWrite && (listQuery.data?.canWrite ?? true);

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          closeLabel={tc('close')}
          className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
          data-testid="project-intake-forms-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription>{t('subtitle')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-5">
            {createdBanner && (
              <div
                className="space-y-2 rounded-lg border border-border bg-muted/40 p-3"
                data-testid="intake-created-url-banner"
              >
                <p className="text-xs font-semibold text-foreground">
                  {t('copyOnceTitle', { title: createdBanner.title })}
                </p>
                <p className="text-xs text-muted-foreground">{t('copyOnceHint')}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    ref={urlInputRef}
                    readOnly
                    value={createdBanner.url}
                    aria-label={t('urlInputLabel')}
                    data-testid="intake-created-url-input"
                    className="min-h-11 flex-1 font-mono text-xs"
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <Button
                    type="button"
                    size="sm"
                    className="min-h-11"
                    data-testid="intake-created-copy-btn"
                    onClick={() => void handleCopyUrl()}
                  >
                    {copied ? t('copiedBtn') : t('copyBtn')}
                  </Button>
                </div>
              </div>
            )}

            {effectiveCanWrite && (
              <form
                onSubmit={handleCreate}
                className="space-y-3 rounded-lg border border-border bg-card p-4"
                data-testid="intake-create-form"
              >
                <h3 className="text-sm font-semibold text-foreground">{t('createHeading')}</h3>
                {createMutation.error && <ErrorText>{errorMessage(createMutation.error)}</ErrorText>}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="intake-form-title">{t('titleLabel')}</Label>
                    <Input
                      id="intake-form-title"
                      data-testid="intake-form-title-input"
                      required
                      maxLength={PROJECT_INTAKE_TITLE_MAX}
                      value={title}
                      placeholder={t('titlePlaceholder')}
                      onChange={(e) => setTitle(e.target.value)}
                      className="min-h-11"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="intake-form-expiry">{t('expiryLabel')}</Label>
                    <NativeSelect
                      id="intake-form-expiry"
                      data-testid="intake-form-expiry-select"
                      value={expiryOption}
                      onChange={(e) => setExpiryOption(e.target.value as 'none' | '7' | '30' | '90')}
                      className="w-full [&>select]:min-h-11"
                    >
                      <NativeSelectOption value="none">{t('expiryNone')}</NativeSelectOption>
                      <NativeSelectOption value="7">{t('expiryDays', { days: '7' })}</NativeSelectOption>
                      <NativeSelectOption value="30">{t('expiryDays', { days: '30' })}</NativeSelectOption>
                      <NativeSelectOption value="90">{t('expiryDays', { days: '90' })}</NativeSelectOption>
                    </NativeSelect>
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="intake-form-desc">{t('descriptionLabel')}</Label>
                  <Textarea
                    id="intake-form-desc"
                    data-testid="intake-form-description-input"
                    rows={2}
                    maxLength={PROJECT_INTAKE_DESCRIPTION_MAX}
                    value={description}
                    placeholder={t('descriptionPlaceholder')}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                </div>
                <fieldset className="space-y-2">
                  <legend className="text-xs font-medium text-muted-foreground">{t('allowedFieldsLegend')}</legend>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                      <Checkbox
                        checked={allowDescription}
                        onCheckedChange={(v) => setAllowDescription(Boolean(v))}
                        data-testid="intake-allow-description"
                      />
                      <span>{t('fieldDescription')}</span>
                    </label>
                    <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                      <Checkbox
                        checked={allowPriority}
                        onCheckedChange={(v) => setAllowPriority(Boolean(v))}
                        data-testid="intake-allow-priority"
                      />
                      <span>{t('fieldPriority')}</span>
                    </label>
                    <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                      <Checkbox
                        checked={allowName}
                        onCheckedChange={(v) => setAllowName(Boolean(v))}
                        data-testid="intake-allow-name"
                      />
                      <span>{t('fieldName')}</span>
                    </label>
                    <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                      <Checkbox
                        checked={allowContact}
                        onCheckedChange={(v) => setAllowContact(Boolean(v))}
                        data-testid="intake-allow-contact"
                      />
                      <span>{t('fieldContact')}</span>
                    </label>
                  </div>
                </fieldset>
                <Button
                  type="submit"
                  className="min-h-11"
                  data-testid="intake-create-submit-btn"
                  disabled={createMutation.isPending || !title.trim()}
                >
                  {createMutation.isPending ? t('creatingBtn') : t('createBtn')}
                </Button>
              </form>
            )}

            <div className="space-y-2.5">
              <h3 className="text-sm font-semibold text-foreground">{t('listHeading')}</h3>
              {listQuery.error && <ErrorText>{errorMessage(listQuery.error)}</ErrorText>}
              {revokeMutation.error && <ErrorText>{errorMessage(revokeMutation.error)}</ErrorText>}
              {listQuery.isPending ? (
                <ListSkeleton rows={2} />
              ) : forms.length === 0 ? (
                <Empty title={t('emptyTitle')} hint={t('emptyBody')} />
              ) : (
                <ul
                  className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card"
                  data-testid="intake-forms-list"
                >
                  {forms.map((form) => (
                    <li
                      key={form.id}
                      data-testid={`intake-form-row-${form.id}`}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-medium text-foreground">{form.title}</span>
                          <Badge variant={formStateVariant(form.state)}>{t(`states.${form.state}`)}</Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {form.expiresAt
                            ? t('expiresMeta', { date: formatDay(form.expiresAt) })
                            : t('noExpiryMeta')}
                        </p>
                      </div>
                      {form.canManage && form.state !== 'revoked' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 text-destructive hover:text-destructive"
                          disabled={revokeMutation.isPending}
                          data-testid={`intake-form-revoke-${form.id}`}
                          onClick={() => setRevokeTarget(form)}
                        >
                          {t('revokeBtn')}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => onOpenChange(false)}>
              {tc('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {revokeTarget && (
        <ConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setRevokeTarget(null);
          }}
          destructive
          title={t('revokeConfirmTitle', { title: revokeTarget.title })}
          description={t('revokeConfirmDesc')}
          confirm={t('revokeBtn')}
          onConfirm={() => {
            revokeMutation.mutate({
              intakeFormId: revokeTarget.id,
              idempotencyKey: crypto.randomUUID(),
            });
          }}
        />
      )}
    </>
  );
}
