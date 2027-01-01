// SPDX-License-Identifier: AGPL-3.0-only
// Manage per-project shareable public intake form links dialog (#8342 Wave 17F, #8703 Wave 19A Slice 3).
// Displays copy-once 256-bit capability URLs (/-/intake/:token), 1-click Copy Link with clipboard fallback,
// custom questions builder (up to 8 typed fields), in-place Edit dialog (preserving shared token),
// expiry selector, allowlisted fields toggles, and live/expired/revoked list with revocation confirmation.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from './confirm-dialog.tsx';
import {
  ProjectIntakeCustomQuestionsEditor,
  customQuestionValidationMessage,
} from './projects/project-intake-custom-questions-editor.tsx';
import { ProjectNativeShareButton } from './projects/project-native-share-button.tsx';
import { Empty, ErrorText, ListSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, getCurrentOrg, orpc } from '../lib/api.ts';
import { copyText } from '../lib/minutes-link.ts';
import {
  buildIntakeIframeEmbedSnippet,
  intakeShareUrl,
  readOwnRecordValue,
  toIntakeCustomQuestionDrafts,
  validateIntakeCustomQuestionDrafts,
  type IntakeCustomQuestionDraft,
} from '../lib/project-portal.ts';
import { toast } from '../lib/toast.ts';

function formStateVariant(state: ProjectIntakeFormItem['state']): 'default' | 'secondary' | 'destructive' {
  if (state === 'live') return 'default';
  if (state === 'revoked') return 'destructive';
  return 'secondary';
}

type CreateExpiryOption = 'none' | '7' | '30' | '90';
type EditExpiryOption = 'keep' | 'none' | '7' | '30' | '90';

interface DialogMutationContext {
  sessionSeq: number;
  editSessionSeq: number;
  revokeSessionSeq: number;
  projectId: string;
  orgSlug: string | null;
  globalOrg: string | null;
}

export function ProjectIntakeFormsDialog({
  open,
  onOpenChange,
  projectId,
  canWrite,
  orgSlug,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  canWrite: boolean;
  orgSlug?: string | null | undefined;
}) {
  const t = useTranslations('projects.intake.admin');
  const tq = useTranslations('projects.intake.admin.customQuestions');
  const tc = useTranslations('common');
  const f = useFormat();
  const queryClient = useQueryClient();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));
  const activeOrgSlug = orgSlug !== undefined ? orgSlug : getCurrentOrg();

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [expiryOption, setExpiryOption] = useState<CreateExpiryOption>('30');
  const [allowDescription, setAllowDescription] = useState(true);
  const [allowPriority, setAllowPriority] = useState(true);
  const [allowName, setAllowName] = useState(true);
  const [allowContact, setAllowContact] = useState(true);
  const [createQuestions, setCreateQuestions] = useState<IntakeCustomQuestionDraft[]>([]);
  const [createQuestionsError, setCreateQuestionsError] = useState<string | null>(null);

  const [createdBanner, setCreatedBanner] = useState<{ formId: string; title: string; url: string } | null>(null);
  const [sessionUrlsByFormId, setSessionUrlsByFormId] = useState<Record<string, string>>({});
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedEmbed, setCopiedEmbed] = useState(false);
  const [manualCopyFallback, setManualCopyFallback] = useState<{
    formId: string;
    kind: 'url' | 'embed';
    value: string;
  } | null>(null);
  const dialogContainerRef = useRef<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const embedInputRef = useRef<HTMLInputElement | null>(null);

  const [editTarget, setEditTarget] = useState<ProjectIntakeFormItem | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editExpiryOption, setEditExpiryOption] = useState<EditExpiryOption>('keep');
  const [editAllowDescription, setEditAllowDescription] = useState(true);
  const [editAllowPriority, setEditAllowPriority] = useState(true);
  const [editAllowName, setEditAllowName] = useState(true);
  const [editAllowContact, setEditAllowContact] = useState(true);
  const [editQuestions, setEditQuestions] = useState<IntakeCustomQuestionDraft[]>([]);
  const [editQuestionsError, setEditQuestionsError] = useState<string | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<ProjectIntakeFormItem | null>(null);

  const mountedRef = useRef(true);
  const sessionSeqRef = useRef(0);
  const editSessionSeqRef = useRef(0);
  const revokeSessionSeqRef = useRef(0);
  const currentScopeRef = useRef({ open, projectId, orgSlug: activeOrgSlug });

  useEffect(() => {
    currentScopeRef.current = { open, projectId, orgSlug: activeOrgSlug };
    sessionSeqRef.current += 1;
    editSessionSeqRef.current += 1;
    revokeSessionSeqRef.current += 1;
  }, [open, projectId, activeOrgSlug]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionSeqRef.current += 1;
    };
  }, []);

  const captureMutationContext = (): DialogMutationContext => ({
    sessionSeq: sessionSeqRef.current,
    editSessionSeq: editSessionSeqRef.current,
    revokeSessionSeq: revokeSessionSeqRef.current,
    projectId,
    orgSlug: activeOrgSlug,
    globalOrg: getCurrentOrg(),
  });

  const isCurrentDialogSession = (ctx: DialogMutationContext | undefined): ctx is DialogMutationContext =>
    Boolean(
      ctx &&
        mountedRef.current &&
        currentScopeRef.current.open &&
        ctx.sessionSeq === sessionSeqRef.current &&
        ctx.projectId === currentScopeRef.current.projectId &&
        ctx.orgSlug === currentScopeRef.current.orgSlug &&
        getCurrentOrg() === ctx.globalOrg,
    );

  const listQuery = useQuery({
    ...orpc.projects.intakeForms.list.queryOptions({ input: { projectId } }),
    enabled: open && projectId.length > 0,
    retry: false,
  });

  const invalidate = (targetProjectId: string) => {
    void queryClient.invalidateQueries({
      queryKey: orpc.projects.intakeForms.list.queryOptions({ input: { projectId: targetProjectId } }).queryKey,
    });
  };

  const createMutation = useMutation(
    orpc.projects.intakeForms.create.mutationOptions({
      onMutate: () => captureMutationContext(),
      onSuccess: (res, _vars, ctx) => {
        invalidate(ctx?.projectId ?? projectId);
        if (!isCurrentDialogSession(ctx)) return;
        const origin = typeof window !== 'undefined' ? (window.location?.origin ?? '') : '';
        const shareUrl = intakeShareUrl(origin, res.intakePath);
        setCreatedBanner({
          formId: res.form.id,
          title: res.form.title,
          url: shareUrl,
        });
        setSessionUrlsByFormId((prev) => ({ ...prev, [res.form.id]: shareUrl }));
        setCopiedUrl(false);
        setCopiedEmbed(false);
        setManualCopyFallback(null);
        setTitle('');
        setDescription('');
        setCreateQuestions([]);
        setCreateQuestionsError(null);
        toast(t('createdToast'), 'success');
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.projects.intakeForms.update.mutationOptions({
      onMutate: () => captureMutationContext(),
      onSuccess: (_res, vars, ctx) => {
        invalidate(ctx?.projectId ?? projectId);
        if (!isCurrentDialogSession(ctx)) return;
        setCreatedBanner((prev) =>
          prev && prev.formId === vars.intakeFormId && vars.title
            ? { ...prev, title: vars.title }
            : prev,
        );
        if (ctx.editSessionSeq === editSessionSeqRef.current) {
          setEditTarget(null);
          setEditQuestionsError(null);
        }
        toast(t('updatedToast'), 'success');
      },
    }),
  );

  const revokeMutation = useMutation(
    orpc.projects.intakeForms.revoke.mutationOptions({
      onMutate: () => captureMutationContext(),
      onSuccess: (_res, vars, ctx) => {
        invalidate(ctx?.projectId ?? projectId);
        if (!isCurrentDialogSession(ctx)) return;
        setSessionUrlsByFormId((prev) => {
          if (!Object.hasOwn(prev, vars.intakeFormId)) return prev;
          const next = { ...prev };
          delete next[vars.intakeFormId];
          return next;
        });
        setCreatedBanner((prev) => (prev && prev.formId === vars.intakeFormId ? null : prev));
        setManualCopyFallback((prev) => (prev && prev.formId === vars.intakeFormId ? null : prev));
        if (ctx.revokeSessionSeq === revokeSessionSeqRef.current) {
          setRevokeTarget(null);
        }
        toast(t('revokedToast'), 'success');
      },
    }),
  );

  const resetMutationsRef = useRef(() => {});
  resetMutationsRef.current = () => {
    createMutation.reset();
    updateMutation.reset();
    revokeMutation.reset();
  };

  // Wipe one-time capability URLs and transient sub-dialogs whenever the dialog closes/reopens or project/org changes.
  const prevEffectOpenRef = useRef(open);
  useEffect(() => {
    const wasOpen = prevEffectOpenRef.current;
    prevEffectOpenRef.current = open;
    if (open && wasOpen) return;
    setCreatedBanner(null);
    setSessionUrlsByFormId({});
    setCopiedUrl(false);
    setCopiedEmbed(false);
    setManualCopyFallback(null);
    setEditTarget(null);
    setEditQuestions([]);
    setEditQuestionsError(null);
    setRevokeTarget(null);
    setCreateQuestionsError(null);
    resetMutationsRef.current();
  }, [open]);

  useEffect(() => {
    setTitle('');
    setDescription('');
    setExpiryOption('30');
    setAllowDescription(true);
    setAllowPriority(true);
    setAllowName(true);
    setAllowContact(true);
    setCreateQuestions([]);
    setCreateQuestionsError(null);
    setCreatedBanner(null);
    setSessionUrlsByFormId({});
    setCopiedUrl(false);
    setCopiedEmbed(false);
    setManualCopyFallback(null);
    setEditTarget(null);
    setEditQuestions([]);
    setEditQuestionsError(null);
    setRevokeTarget(null);
    resetMutationsRef.current();
  }, [projectId, activeOrgSlug]);

  const openEditDialog = (form: ProjectIntakeFormItem) => {
    editSessionSeqRef.current += 1;
    updateMutation.reset();
    setEditTarget(form);
    setEditTitle(form.title);
    setEditDescription(form.description ?? '');
    setEditExpiryOption('keep');
    setEditAllowDescription(form.allowedFields.description);
    setEditAllowPriority(form.allowedFields.priority);
    setEditAllowName(form.allowedFields.submitterName);
    setEditAllowContact(form.allowedFields.submitterContact);
    setEditQuestions(toIntakeCustomQuestionDrafts(form.customQuestions));
    setEditQuestionsError(null);
  };

  const closeEditDialog = () => {
    editSessionSeqRef.current += 1;
    setEditTarget(null);
    setEditQuestionsError(null);
  };

  const openRevokeDialog = (form: ProjectIntakeFormItem) => {
    revokeSessionSeqRef.current += 1;
    revokeMutation.reset();
    setRevokeTarget(form);
  };

  const closeRevokeDialog = () => {
    revokeSessionSeqRef.current += 1;
    setRevokeTarget(null);
  };

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    const validated = validateIntakeCustomQuestionDrafts(createQuestions);
    if (!validated.ok) {
      setCreateQuestionsError(
        customQuestionValidationMessage(validated.code, validated.questionIndex, (key, vals) =>
          tq(key as never, vals as never),
        ),
      );
      return;
    }
    setCreateQuestionsError(null);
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
      ...(validated.questions.length > 0 ? { customQuestions: validated.questions } : {}),
      expiresInDays,
    });
  };

  const handleUpdate = (e: FormEvent) => {
    e.preventDefault();
    if (!editTarget || !editTitle.trim()) return;
    const validated = validateIntakeCustomQuestionDrafts(editQuestions);
    if (!validated.ok) {
      setEditQuestionsError(
        customQuestionValidationMessage(validated.code, validated.questionIndex, (key, vals) =>
          tq(key as never, vals as never),
        ),
      );
      return;
    }
    setEditQuestionsError(null);

    const expiryPatch =
      editExpiryOption === 'keep'
        ? {}
        : editExpiryOption === 'none'
          ? { clearExpiry: true as const }
          : { expiryDays: Number(editExpiryOption) };

    updateMutation.mutate({
      intakeFormId: editTarget.id,
      idempotencyKey: crypto.randomUUID(),
      title: editTitle.trim(),
      description: editDescription.trim() ? editDescription.trim() : null,
      allowedFields: {
        description: editAllowDescription,
        priority: editAllowPriority,
        submitterName: editAllowName,
        submitterContact: editAllowContact,
      },
      customQuestions: validated.questions,
      ...expiryPatch,
    });
  };

  const copyViaTemporaryTextarea = (value: string): boolean => {
    if (typeof document === 'undefined') return false;
    const host = dialogContainerRef.current ?? document.body;
    if (!host) return false;
    const priorActive = document.activeElement as { focus?: () => void } | null;
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    area.style.top = '0';
    host.appendChild(area);
    let copied = false;
    try {
      area.focus();
      (area as { select?: () => void }).select?.();
      copied = typeof document.execCommand === 'function' ? document.execCommand('copy') === true : false;
      return copied;
    } finally {
      if (area.parentNode) {
        area.parentNode.removeChild(area);
      }
      if (copied && priorActive && typeof priorActive.focus === 'function') {
        priorActive.focus();
      }
    }
  };

  const copyWithFallback = async (
    value: string,
    inputRef?: React.RefObject<HTMLInputElement | null>,
  ): Promise<boolean> =>
    copyText(value, {
      clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
      execCopy: () => {
        const el = inputRef?.current;
        if (el) {
          el.focus();
          (el as { select?: () => void }).select?.();
          return typeof document !== 'undefined' && typeof document.execCommand === 'function'
            ? document.execCommand('copy') === true
            : false;
        }
        return copyViaTemporaryTextarea(value);
      },
    });

  const handleCopyUrl = async (url: string, options?: { fromBanner?: boolean; formId?: string }) => {
    const sessionAtStart = sessionSeqRef.current;
    const orgAtStart = getCurrentOrg();
    const ok = await copyWithFallback(url, options?.fromBanner ? urlInputRef : undefined);
    if (
      !mountedRef.current ||
      !currentScopeRef.current.open ||
      sessionSeqRef.current !== sessionAtStart ||
      getCurrentOrg() !== orgAtStart
    ) {
      return;
    }
    if (ok) {
      if (options?.fromBanner) setCopiedUrl(true);
      setManualCopyFallback(null);
      toast(t('copiedToast'), 'success');
      return;
    }
    if (options?.fromBanner) {
      urlInputRef.current?.focus();
      (urlInputRef.current as { select?: () => void } | null)?.select?.();
    } else if (options?.formId) {
      setManualCopyFallback({ formId: options.formId, kind: 'url', value: url });
    }
    toast(t('copyFailedToast'), 'error');
  };

  const handleCopyEmbed = async (
    url: string,
    formTitle: string,
    options?: { fromBanner?: boolean; formId?: string },
  ) => {
    const snippet = buildIntakeIframeEmbedSnippet(url, formTitle);
    if (!snippet) return;
    const sessionAtStart = sessionSeqRef.current;
    const orgAtStart = getCurrentOrg();
    const ok = await copyWithFallback(snippet, options?.fromBanner ? embedInputRef : undefined);
    if (
      !mountedRef.current ||
      !currentScopeRef.current.open ||
      sessionSeqRef.current !== sessionAtStart ||
      getCurrentOrg() !== orgAtStart
    ) {
      return;
    }
    if (ok) {
      if (options?.fromBanner) setCopiedEmbed(true);
      setManualCopyFallback(null);
      toast(t('copiedEmbedToast'), 'success');
      return;
    }
    if (options?.fromBanner) {
      embedInputRef.current?.focus();
      (embedInputRef.current as { select?: () => void } | null)?.select?.();
    } else if (options?.formId) {
      setManualCopyFallback({ formId: options.formId, kind: 'embed', value: snippet });
    }
    toast(t('copyFailedToast'), 'error');
  };

  const forms = listQuery.data?.forms ?? [];
  const effectiveCanWrite = canWrite && (listQuery.data?.canWrite ?? true);
  const createdEmbedSnippet = createdBanner
    ? buildIntakeIframeEmbedSnippet(createdBanner.url, createdBanner.title)
    : '';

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

          <div ref={dialogContainerRef} className="space-y-5">
            {createdBanner && (
              <div
                className="space-y-3 rounded-lg border border-border bg-muted/40 p-3"
                data-testid="intake-created-url-banner"
              >
                <div className="space-y-1">
                  <p className="text-xs font-semibold text-foreground">
                    {t('copyOnceTitle', { title: createdBanner.title })}
                  </p>
                  <p className="text-xs text-muted-foreground">{t('copyOnceHint')}</p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    ref={urlInputRef}
                    readOnly
                    value={createdBanner.url}
                    aria-label={t('urlInputLabel')}
                    data-testid="intake-created-url-input"
                    className="min-h-11 min-w-0 flex-1 font-mono text-xs"
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <Button
                    type="button"
                    size="sm"
                    className="min-h-11"
                    data-testid="intake-created-copy-btn"
                    onClick={() => void handleCopyUrl(createdBanner.url, { fromBanner: true })}
                  >
                    {copiedUrl ? t('copiedBtn') : t('copyLinkBtn')}
                  </Button>
                  <ProjectNativeShareButton
                    url={createdBanner.url}
                    title={createdBanner.title}
                    label={t('shareBtn')}
                    ariaLabel={t('shareAriaLabel', { title: createdBanner.title })}
                    sharedToast={t('sharedToast')}
                    copiedToast={t('copiedToast')}
                    failedToast={t('shareFailedToast')}
                    size="sm"
                    testId="intake-created-share-btn"
                    onShared={() => setCopiedUrl(false)}
                    onCopied={() => setCopiedUrl(true)}
                    createStaleCheck={() => {
                      const sessionAtStart = sessionSeqRef.current;
                      const orgAtStart = getCurrentOrg();
                      return () =>
                        !currentScopeRef.current.open ||
                        sessionSeqRef.current !== sessionAtStart ||
                        getCurrentOrg() !== orgAtStart;
                    }}
                  />
                </div>

                {createdEmbedSnippet ? (
                  <div className="space-y-1.5 border-t border-border pt-2.5">
                    <p className="text-xs font-medium text-muted-foreground">{t('embedSnippetLabel')}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        ref={embedInputRef}
                        readOnly
                        value={createdEmbedSnippet}
                        aria-label={t('embedSnippetLabel')}
                        data-testid="intake-created-embed-input"
                        className="min-h-11 min-w-0 flex-1 font-mono text-xs"
                        onFocus={(e) => e.currentTarget.select()}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11"
                        data-testid="intake-created-copy-embed-btn"
                        onClick={() =>
                          void handleCopyEmbed(createdBanner.url, createdBanner.title, { fromBanner: true })
                        }
                      >
                        {copiedEmbed ? t('copiedEmbedBtn') : t('copyEmbedBtn')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p
                    className="text-xs text-muted-foreground"
                    data-testid="intake-standalone-policy-note"
                  >
                    {t('standaloneOnlyHint')}
                  </p>
                )}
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
                      onChange={(e) => setExpiryOption(e.target.value as CreateExpiryOption)}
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

                <ProjectIntakeCustomQuestionsEditor
                  questions={createQuestions}
                  onChange={(next) => {
                    setCreateQuestions(next);
                    if (createQuestionsError) setCreateQuestionsError(null);
                  }}
                  disabled={createMutation.isPending}
                  idPrefix="intake-create"
                  testIdPrefix="intake-create-custom"
                  error={createQuestionsError}
                />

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
                  {forms.map((form) => {
                    const sessionUrl = readOwnRecordValue(sessionUrlsByFormId, form.id);
                    const rowEmbedSnippet = sessionUrl ? buildIntakeIframeEmbedSnippet(sessionUrl, form.title) : '';
                    const rowManualFallback =
                      manualCopyFallback && manualCopyFallback.formId === form.id && form.state !== 'revoked'
                        ? manualCopyFallback
                        : null;
                    return (
                      <li
                        key={form.id}
                        data-testid={`intake-form-row-${form.id}`}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-medium text-foreground">{form.title}</span>
                            <Badge variant={formStateVariant(form.state)}>{t(`states.${form.state}`)}</Badge>
                            {form.customQuestions.length > 0 && (
                              <Badge variant="outline" className="tabular-nums">
                                {t('customQuestionsCount', { count: form.customQuestions.length })}
                              </Badge>
                            )}
                          </div>
                          <p className="text-xs text-muted-foreground">
                            {form.expiresAt
                              ? t('expiresMeta', { date: formatDay(form.expiresAt) })
                              : t('noExpiryMeta')}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {sessionUrl && form.state !== 'revoked' && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="min-h-11 gap-1.5"
                                data-testid={`intake-form-copy-link-${form.id}`}
                                onClick={() => void handleCopyUrl(sessionUrl, { formId: form.id })}
                              >
                                <ProjectIcon name="link" className="size-3.5" />
                                <span>{t('copyLinkBtn')}</span>
                              </Button>
                              <ProjectNativeShareButton
                                url={sessionUrl}
                                title={form.title}
                                label={t('shareBtn')}
                                ariaLabel={t('shareAriaLabel', { title: form.title })}
                                sharedToast={t('sharedToast')}
                                copiedToast={t('copiedToast')}
                                failedToast={t('shareFailedToast')}
                                size="sm"
                                testId={`intake-form-share-link-${form.id}`}
                                createStaleCheck={() => {
                                  const sessionAtStart = sessionSeqRef.current;
                                  const orgAtStart = getCurrentOrg();
                                  return () =>
                                    !currentScopeRef.current.open ||
                                    sessionSeqRef.current !== sessionAtStart ||
                                    getCurrentOrg() !== orgAtStart;
                                }}
                              />
                              {rowEmbedSnippet && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="min-h-11 gap-1.5"
                                  data-testid={`intake-form-copy-embed-${form.id}`}
                                  onClick={() => void handleCopyEmbed(sessionUrl, form.title, { formId: form.id })}
                                >
                                  <ProjectIcon name="template" className="size-3.5" />
                                  <span>{t('copyEmbedBtn')}</span>
                                </Button>
                              )}
                            </>
                          )}
                          {form.canManage && form.state !== 'revoked' && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="min-h-11 gap-1.5"
                                disabled={updateMutation.isPending || revokeMutation.isPending}
                                data-testid={`intake-form-edit-${form.id}`}
                                onClick={() => openEditDialog(form)}
                              >
                                <ProjectIcon name="edit" className="size-3.5" />
                                <span>{t('editBtn')}</span>
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="min-h-11 text-destructive hover:text-destructive"
                                disabled={revokeMutation.isPending}
                                data-testid={`intake-form-revoke-${form.id}`}
                                onClick={() => openRevokeDialog(form)}
                              >
                                {t('revokeBtn')}
                              </Button>
                            </>
                          )}
                        </div>
                        {rowManualFallback && (
                          <div
                            className="w-full space-y-1.5 border-t border-border pt-2.5"
                            data-testid={`intake-form-manual-copy-box-${form.id}`}
                          >
                            <p
                              id={`intake-manual-copy-hint-${form.id}`}
                              className="text-xs text-muted-foreground"
                            >
                              {t('manualCopyHint')}
                            </p>
                            <Input
                              readOnly
                              value={rowManualFallback.value}
                              aria-label={t('manualCopyLabel')}
                              aria-describedby={`intake-manual-copy-hint-${form.id}`}
                              data-testid={`intake-form-manual-copy-${form.id}`}
                              className="min-h-11 font-mono text-xs"
                              onFocus={(e) => e.currentTarget.select()}
                            />
                          </div>
                        )}
                      </li>
                    );
                  })}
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

      {editTarget && (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next) {
              closeEditDialog();
            }
          }}
        >
          <DialogContent
            closeLabel={tc('close')}
            className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
            data-testid="intake-edit-dialog"
          >
            <DialogHeader>
              <DialogTitle>{t('editDialogTitle')}</DialogTitle>
              <DialogDescription>{t('editDialogSubtitle')}</DialogDescription>
            </DialogHeader>
            <form onSubmit={handleUpdate} className="space-y-4" data-testid="intake-edit-form">
              {updateMutation.error && <ErrorText>{errorMessage(updateMutation.error)}</ErrorText>}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="intake-edit-title">{t('titleLabel')}</Label>
                  <Input
                    id="intake-edit-title"
                    data-testid="intake-edit-title-input"
                    required
                    maxLength={PROJECT_INTAKE_TITLE_MAX}
                    value={editTitle}
                    placeholder={t('titlePlaceholder')}
                    onChange={(e) => setEditTitle(e.target.value)}
                    className="min-h-11"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="intake-edit-expiry">{t('expiryLabel')}</Label>
                  <NativeSelect
                    id="intake-edit-expiry"
                    data-testid="intake-edit-expiry-select"
                    value={editExpiryOption}
                    onChange={(e) => setEditExpiryOption(e.target.value as EditExpiryOption)}
                    className="w-full [&>select]:min-h-11"
                  >
                    <NativeSelectOption value="keep">{t('expiryKeep')}</NativeSelectOption>
                    <NativeSelectOption value="none">{t('expiryNone')}</NativeSelectOption>
                    <NativeSelectOption value="7">{t('expiryDays', { days: '7' })}</NativeSelectOption>
                    <NativeSelectOption value="30">{t('expiryDays', { days: '30' })}</NativeSelectOption>
                    <NativeSelectOption value="90">{t('expiryDays', { days: '90' })}</NativeSelectOption>
                  </NativeSelect>
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="intake-edit-desc">{t('descriptionLabel')}</Label>
                <Textarea
                  id="intake-edit-desc"
                  data-testid="intake-edit-description-input"
                  rows={2}
                  maxLength={PROJECT_INTAKE_DESCRIPTION_MAX}
                  value={editDescription}
                  placeholder={t('descriptionPlaceholder')}
                  onChange={(e) => setEditDescription(e.target.value)}
                />
              </div>

              <fieldset className="space-y-2">
                <legend className="text-xs font-medium text-muted-foreground">{t('allowedFieldsLegend')}</legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                    <Checkbox
                      checked={editAllowDescription}
                      onCheckedChange={(v) => setEditAllowDescription(Boolean(v))}
                      data-testid="intake-edit-allow-description"
                    />
                    <span>{t('fieldDescription')}</span>
                  </label>
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                    <Checkbox
                      checked={editAllowPriority}
                      onCheckedChange={(v) => setEditAllowPriority(Boolean(v))}
                      data-testid="intake-edit-allow-priority"
                    />
                    <span>{t('fieldPriority')}</span>
                  </label>
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                    <Checkbox
                      checked={editAllowName}
                      onCheckedChange={(v) => setEditAllowName(Boolean(v))}
                      data-testid="intake-edit-allow-name"
                    />
                    <span>{t('fieldName')}</span>
                  </label>
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                    <Checkbox
                      checked={editAllowContact}
                      onCheckedChange={(v) => setEditAllowContact(Boolean(v))}
                      data-testid="intake-edit-allow-contact"
                    />
                    <span>{t('fieldContact')}</span>
                  </label>
                </div>
              </fieldset>

              <ProjectIntakeCustomQuestionsEditor
                questions={editQuestions}
                onChange={(next) => {
                  setEditQuestions(next);
                  if (editQuestionsError) setEditQuestionsError(null);
                }}
                disabled={updateMutation.isPending}
                idPrefix="intake-edit"
                testIdPrefix="intake-edit-custom"
                error={editQuestionsError}
              />

              <DialogFooter className="gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={updateMutation.isPending}
                  onClick={closeEditDialog}
                >
                  {tc('cancel')}
                </Button>
                <Button
                  type="submit"
                  className="min-h-11"
                  data-testid="intake-edit-submit-btn"
                  disabled={updateMutation.isPending || !editTitle.trim()}
                >
                  {updateMutation.isPending ? t('savingBtn') : t('saveBtn')}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {revokeTarget && (
        <ConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) closeRevokeDialog();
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
