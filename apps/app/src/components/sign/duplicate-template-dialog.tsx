// SPDX-License-Identifier: AGPL-3.0-only
// 1-click template clone & variant builder dialog (eSign Slice 85, Wave 23 package C, #8635).
// Clones a template through sign.template.create with sourceTemplateId, keeping documents, Word merge
// variables, roles, normalized fields (with an explicit toggle to keep or reset conditional visibility
// and Decimal formula rules), pre-send approvers, and shared summary, while never copying live direct
// signing links or Public Hub bindings. After creation, the writer can open the new variant directly
// in the template editor or ask Vy (with neutral title omission and local rule-based fallback when AI
// is off or out of budget) to suggest missing common fields and tick which ones to add.
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';
import {
  DUPLICATE_TEMPLATE_DESCRIPTION_MAX,
  DUPLICATE_TEMPLATE_TITLE_MAX,
  buildDefaultDuplicateTemplateTitle,
  classifyDuplicateTemplateError,
  duplicateTemplateInvalidateQueryKeys,
  normalizeDuplicateTemplateText,
} from '../../lib/sign-duplicate-template.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { ErrorText } from '../ui.tsx';
import {
  missingSuggestedTemplateFields,
  pickSuggestionTargetRole,
  placeSuggestedField,
  rekeyPicksAgainstFields,
  type SaveAsTemplateSuggestion,
} from './save-as-template-dialog.tsx';

export interface DuplicateTemplateSourceInfo {
  readonly id: string;
  readonly title: string;
  readonly description?: string | null | undefined;
  readonly routingMode?: 'sequential' | 'parallel' | undefined;
  readonly documentCount?: number | undefined;
  readonly roleCount: number;
  readonly fieldCount: number;
}

export interface DuplicateTemplateCreatedVariant {
  readonly templateId: string;
  readonly status: 'draft' | 'active' | 'archived';
  readonly title: string;
}

export interface DuplicateTemplateDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly triggerRef?: RefObject<HTMLElement | null> | undefined;
  readonly sourceTemplate: DuplicateTemplateSourceInfo | null;
  readonly canUseAi?: boolean | undefined;
  readonly onCloned?: ((result: DuplicateTemplateCreatedVariant) => Promise<void> | void) | undefined;
  readonly onOpenVariant: (templateId: string, status: 'draft' | 'active' | 'archived') => void;
}

type VariantVyState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'loading' }
  | {
      readonly phase: 'ready';
      readonly source: 'ai' | 'deterministic';
      readonly missing: readonly SaveAsTemplateSuggestion[];
    }
  | { readonly phase: 'error'; readonly error: unknown };

export function DuplicateTemplateDialog({
  open,
  onOpenChange,
  triggerRef,
  sourceTemplate,
  canUseAi = true,
  onCloned,
  onOpenVariant,
}: DuplicateTemplateDialogProps) {
  const t = useTranslations('sign.duplicateTemplate');
  const common = useTranslations('common');
  const locale = useLocale();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const aiAvailability = useAiAvailability('sign', { enabled: open && canUseAi });
  const aiOffOrBudgetStop = aiAvailability.status === 'off' || aiAvailability.status === 'budgetStop';
  const queryClient = useQueryClient();
  const idPrefix = useId();

  const sourceId = sourceTemplate?.id ?? '';
  const sourceTitle = sourceTemplate?.title ?? '';
  const sourceDescription = sourceTemplate?.description ?? '';
  const docCount = Math.max(1, sourceTemplate?.documentCount ?? 1);
  const roleCount = sourceTemplate?.roleCount ?? 0;
  const fieldCount = sourceTemplate?.fieldCount ?? 0;

  const [title, setTitle] = useState(() =>
    buildDefaultDuplicateTemplateTitle(sourceTitle, t('copySuffix')),
  );
  const [description, setDescription] = useState(() => sourceDescription ?? '');
  const [copyFieldLogic, setCopyFieldLogic] = useState(true);
  const [titleError, setTitleError] = useState(false);
  const [submitError, setSubmitError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);

  const [clonedVariant, setClonedVariant] = useState<DuplicateTemplateCreatedVariant | null>(null);
  const [vyState, setVyState] = useState<VariantVyState>({ phase: 'idle' });
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(new Set());
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<unknown>(null);
  const [appliedCount, setAppliedCount] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const wasOpenRef = useRef(open);
  const prevSourceIdRef = useRef(sourceId);
  const opSeqRef = useRef(0);
  const submittingRef = useRef(false);
  const vyLoadingRef = useRef(false);
  const applyingRef = useRef(false);
  const skipTriggerRestoreRef = useRef(false);
  const pendingVyHeadingFocusRef = useRef(false);
  const createdHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const vyHeadingRef = useRef<HTMLHeadingElement | null>(null);

  const vyLoading = vyState.phase === 'loading';
  const busy = submitting || vyLoading || applying;

  // Reset form state on closed -> open transition or source template switch, and restore trigger focus on close.
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    const sourceChanged = prevSourceIdRef.current !== sourceId;
    wasOpenRef.current = open;
    prevSourceIdRef.current = sourceId;

    if ((open && !wasOpen) || (open && sourceChanged)) {
      opSeqRef.current += 1;
      submittingRef.current = false;
      vyLoadingRef.current = false;
      applyingRef.current = false;
      skipTriggerRestoreRef.current = false;
      pendingVyHeadingFocusRef.current = false;
      setTitle(buildDefaultDuplicateTemplateTitle(sourceTitle, t('copySuffix')));
      setDescription(sourceDescription ?? '');
      setCopyFieldLogic(true);
      setTitleError(false);
      setSubmitError(null);
      setSubmitting(false);
      setClonedVariant(null);
      setVyState({ phase: 'idle' });
      setSelectedKeys(new Set());
      setApplying(false);
      setApplyError(null);
      setAppliedCount(null);
      setAnnouncement('');
      return;
    }

    if (!open && wasOpen) {
      opSeqRef.current += 1;
      submittingRef.current = false;
      vyLoadingRef.current = false;
      applyingRef.current = false;
      if (!skipTriggerRestoreRef.current) {
        const triggerEl = triggerRef?.current;
        if (triggerEl && typeof document !== 'undefined' && document.activeElement !== triggerEl) {
          triggerEl.focus();
        }
      }
    }
  }, [open, sourceId, sourceTitle, sourceDescription, t, triggerRef]);

  // Move focus to the Step 2 heading when the form unmounts into the post-clone variant view.
  useEffect(() => {
    if (!open || !clonedVariant) return;
    createdHeadingRef.current?.focus();
  }, [open, clonedVariant]);

  // If applying fields emptied the checklist (unmounting the Apply button), move focus to the Vy heading.
  useEffect(() => {
    if (!pendingVyHeadingFocusRef.current) return;
    if (vyState.phase === 'ready' && vyState.missing.length === 0) {
      pendingVyHeadingFocusRef.current = false;
      vyHeadingRef.current?.focus();
    }
  }, [vyState]);

  const submitErrorText = useMemo(() => {
    if (submitError === null) return null;
    const kind = classifyDuplicateTemplateError(submitError);
    if (kind === 'forbidden') return t('errorForbidden');
    if (kind === 'notFound') return t('errorNotFound');
    if (kind === 'limit') return t('errorLimit');
    if (kind === 'inspectFailed') return t('errorInspectFailed');
    return errorMessage(submitError) || t('errorGeneric');
  }, [submitError, t]);

  const invalidateClonedTemplate = async (templateId: string) => {
    for (const queryKey of duplicateTemplateInvalidateQueryKeys(templateId)) {
      await queryClient.invalidateQueries({ queryKey: [...queryKey] });
    }
  };

  const executeClone = async (openDirectlyAfterClone: boolean) => {
    if (!sourceTemplate || submittingRef.current || busy || clonedVariant !== null) return;
    const cleanTitle = normalizeDuplicateTemplateText(title, DUPLICATE_TEMPLATE_TITLE_MAX);
    if (!cleanTitle) {
      setTitleError(true);
      return;
    }
    const cleanDescription = normalizeDuplicateTemplateText(
      description,
      DUPLICATE_TEMPLATE_DESCRIPTION_MAX,
    );
    const seq = ++opSeqRef.current;
    setTitleError(false);
    setSubmitError(null);
    submittingRef.current = true;
    setSubmitting(true);
    try {
      // Omit routingMode so templates.ts inherits the live FOR SHARE routing_mode (#8680).
      const res = await signApi.duplicateTemplate({
        sourceTemplateId: sourceTemplate.id,
        title: cleanTitle,
        description: cleanDescription,
        copyFieldLogic,
      });
      if (opSeqRef.current !== seq) return;
      const created: DuplicateTemplateCreatedVariant = {
        templateId: res.templateId,
        status: res.status,
        title: cleanTitle,
      };
      await invalidateClonedTemplate(res.templateId);
      if (onCloned) {
        await onCloned(created);
      }
      if (opSeqRef.current !== seq) return;
      if (openDirectlyAfterClone) {
        skipTriggerRestoreRef.current = true;
        onOpenChange(false);
        onOpenVariant(created.templateId, created.status);
        return;
      }
      setClonedVariant(created);
      setAnnouncement(t('announceCreated', { title: cleanTitle }));
    } catch (err) {
      if (opSeqRef.current !== seq) return;
      setSubmitError(err);
    } finally {
      if (opSeqRef.current === seq) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void executeClone(false);
  };

  const handleRunVySuggest = async () => {
    if (!clonedVariant || vyLoadingRef.current || busy) return;
    const seq = ++opSeqRef.current;
    vyLoadingRef.current = true;
    setVyState({ phase: 'loading' });
    setApplyError(null);
    setAppliedCount(null);
    try {
      const [suggested, detail] = await Promise.all([
        // omitTitle: prevents counterparty names saved in template titles from reaching the model (#8426).
        signApi.suggestTemplateFields({
          templateId: clonedVariant.templateId,
          language,
          omitTitle: true,
        }),
        signApi.getTemplate(clonedVariant.templateId),
      ]);
      if (opSeqRef.current !== seq) return;
      // AI output is tainted: only populates an unchecked checklist for the person to review and tick.
      const targetRole = pickSuggestionTargetRole(detail.roles);
      const missing = missingSuggestedTemplateFields(
        detail.fields,
        suggested.fields,
        targetRole?.id ?? null,
      );
      setSelectedKeys(new Set());
      setVyState({
        phase: 'ready',
        source: suggested.source,
        missing,
      });
      setAnnouncement(t('announceSuggested', { count: missing.length }));
    } catch (err) {
      if (opSeqRef.current !== seq) return;
      setVyState({ phase: 'error', error: err });
    } finally {
      if (opSeqRef.current === seq) {
        vyLoadingRef.current = false;
      }
    }
  };

  const handleToggleKey = (fieldKey: string, checked: boolean) => {
    if (busy) return;
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (checked) next.add(fieldKey);
      else next.delete(fieldKey);
      return next;
    });
  };

  const handleApplySelected = async () => {
    if (!clonedVariant || vyState.phase !== 'ready' || applyingRef.current || busy) return;
    const picked = vyState.missing.filter((field) => selectedKeys.has(field.fieldKey));
    if (picked.length === 0) return;
    const seq = ++opSeqRef.current;
    applyingRef.current = true;
    setApplying(true);
    setApplyError(null);
    try {
      const detail = await signApi.getTemplate(clonedVariant.templateId);
      if (opSeqRef.current !== seq) return;
      const targetRole = pickSuggestionTargetRole(detail.roles);
      if (!targetRole) {
        setApplyError(new Error(t('applyNoRole')));
        return;
      }
      const firstDocPageCount =
        detail.documents?.find((doc) => doc.docIndex === 1)?.pageCount ?? detail.template.pageCount;
      const toAdd = rekeyPicksAgainstFields(detail.fields, picked);
      await signApi.setTemplateFields(clonedVariant.templateId, [
        ...detail.fields.map((field) => ({
          templateRoleId: field.templateRoleId,
          ...(field.docIndex !== undefined ? { docIndex: field.docIndex } : {}),
          fieldKey: field.fieldKey ?? null,
          fieldType: field.fieldType,
          pageNumber: field.pageNumber,
          xNorm: field.xNorm,
          yNorm: field.yNorm,
          wNorm: field.wNorm,
          hNorm: field.hNorm,
          label: field.label,
          required: field.required,
          fontSizePt: field.fontSizePt,
          options: field.options ?? null,
          condition: field.condition ?? null,
          formula: field.formula ?? null,
        })),
        ...toAdd.map((field) => ({
          templateRoleId: targetRole.id,
          docIndex: 1,
          fieldKey: field.fieldKey,
          fieldType: field.fieldType,
          ...placeSuggestedField(field, firstDocPageCount),
          label: field.label,
          required: field.required,
          fontSizePt: null,
        })),
      ]);
      if (opSeqRef.current !== seq) return;
      await invalidateClonedTemplate(clonedVariant.templateId);
      if (opSeqRef.current !== seq) return;
      const remaining = vyState.missing.filter((field) => !selectedKeys.has(field.fieldKey));
      if (remaining.length === 0) {
        pendingVyHeadingFocusRef.current = true;
      }
      setAppliedCount(toAdd.length);
      setSelectedKeys(new Set());
      setVyState({
        phase: 'ready',
        source: vyState.source,
        missing: remaining,
      });
      setAnnouncement(t('announceApplied', { count: toAdd.length }));
    } catch (err) {
      if (opSeqRef.current !== seq) return;
      setApplyError(err);
    } finally {
      if (opSeqRef.current === seq) {
        applyingRef.current = false;
        setApplying(false);
      }
    }
  };

  const handleOpenVariantInEditor = () => {
    if (!clonedVariant || busy) return;
    skipTriggerRestoreRef.current = true;
    onOpenChange(false);
    onOpenVariant(clonedVariant.templateId, clonedVariant.status);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!busy) onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        className="max-h-[85vh] overflow-y-auto sm:max-w-lg"
        closeLabel={common('close')}
        finalFocus={() => (skipTriggerRestoreRef.current ? false : (triggerRef?.current ?? true))}
        data-testid="sign-duplicate-template-dialog"
      >
        {/* Polite live region mounted empty initially so screen readers only speak user-initiated transitions. */}
        <p
          role="status"
          aria-live="polite"
          className="sr-only"
          data-testid="sign-duplicate-template-live"
        >
          {announcement}
        </p>

        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">{t('dialogTitle')}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {t('dialogDescription')}
          </DialogDescription>
        </DialogHeader>

        {clonedVariant === null ? (
          <form onSubmit={handleFormSubmit} className="space-y-4" noValidate>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline" data-testid="sign-duplicate-template-doc-count">
                {t('docsCount', { count: docCount })}
              </Badge>
              <Badge variant="secondary" data-testid="sign-duplicate-template-role-count">
                {t('rolesCount', { count: roleCount })}
              </Badge>
              <Badge variant="outline" data-testid="sign-duplicate-template-field-count">
                {t('fieldsCount', { count: fieldCount })}
              </Badge>
            </div>

            <p
              className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
              data-testid="sign-duplicate-template-safety-notice"
            >
              {t('privateSafetyNotice')}
            </p>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-title`}>{t('titleLabel')}</Label>
              <Input
                id={`${idPrefix}-title`}
                value={title}
                readOnly={busy}
                aria-disabled={busy || undefined}
                onChange={(e) => {
                  if (busy) return;
                  setTitle(e.target.value);
                  if (titleError) setTitleError(false);
                }}
                maxLength={DUPLICATE_TEMPLATE_TITLE_MAX}
                required
                className="min-h-11"
                aria-invalid={titleError || undefined}
                aria-describedby={titleError ? `${idPrefix}-title-error` : undefined}
                data-testid="sign-duplicate-template-title"
              />
              {titleError ? (
                <ErrorText id={`${idPrefix}-title-error`}>{t('titleRequired')}</ErrorText>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-description`}>{t('descriptionLabel')}</Label>
              <Textarea
                id={`${idPrefix}-description`}
                value={description}
                readOnly={busy}
                aria-disabled={busy || undefined}
                onChange={(e) => {
                  if (busy) return;
                  setDescription(e.target.value);
                }}
                maxLength={DUPLICATE_TEMPLATE_DESCRIPTION_MAX}
                rows={2}
                placeholder={t('descriptionPlaceholder')}
                data-testid="sign-duplicate-template-description"
              />
            </div>

            <div className="space-y-1.5 rounded-lg border border-border px-3 py-2.5">
              <div className="flex min-h-11 items-center gap-2.5">
                <Checkbox
                  id={`${idPrefix}-copy-logic`}
                  checked={copyFieldLogic}
                  aria-disabled={busy || undefined}
                  aria-describedby={`${idPrefix}-copy-logic-hint`}
                  onCheckedChange={(checked) => {
                    if (busy) return;
                    setCopyFieldLogic(checked === true);
                  }}
                  data-testid="sign-duplicate-template-copy-logic"
                />
                <Label
                  htmlFor={`${idPrefix}-copy-logic`}
                  className="flex min-h-11 flex-1 cursor-pointer items-center text-sm font-medium"
                >
                  {t('copyLogicLabel')}
                </Label>
              </div>
              <p id={`${idPrefix}-copy-logic-hint`} className="text-xs text-muted-foreground">
                {t('copyLogicHint')}
              </p>
            </div>

            {submitErrorText ? (
              <Alert variant="destructive" data-testid="sign-duplicate-template-error">
                <AlertDescription>{submitErrorText}</AlertDescription>
              </Alert>
            ) : null}

            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                aria-disabled={busy || undefined}
                className={cn('min-h-11', busy && 'opacity-60')}
                onClick={() => {
                  if (!busy) onOpenChange(false);
                }}
                data-testid="sign-duplicate-template-cancel"
              >
                {common('cancel')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                aria-disabled={busy || undefined}
                aria-busy={submitting || undefined}
                className={cn('min-h-11', busy && 'opacity-60')}
                onClick={() => void executeClone(true)}
                data-testid="sign-duplicate-template-submit-open"
              >
                {t('submitAndOpenButton')}
              </Button>
              <Button
                type="submit"
                aria-disabled={busy || undefined}
                aria-busy={submitting || undefined}
                className={cn('min-h-11', busy && 'opacity-60')}
                onClick={(e) => {
                  e.preventDefault();
                  void executeClone(false);
                }}
                data-testid="sign-duplicate-template-submit"
              >
                {submitting ? t('submittingButton') : t('submitButton')}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="space-y-4" data-testid="sign-duplicate-template-created">
            <Card>
              <CardContent className="space-y-1 py-3">
                <h3
                  ref={createdHeadingRef}
                  tabIndex={-1}
                  className="text-sm font-semibold text-foreground focus-visible:outline-none"
                  data-testid="sign-duplicate-template-created-heading"
                >
                  {t('createdHeading')}
                </h3>
                <p className="text-xs text-muted-foreground">
                  {t('createdDescription', { title: clonedVariant.title })}
                </p>
              </CardContent>
            </Card>

            <section
              className="space-y-2.5 rounded-lg border border-border p-3"
              aria-labelledby={`${idPrefix}-vy-heading`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3
                  id={`${idPrefix}-vy-heading`}
                  ref={vyHeadingRef}
                  tabIndex={-1}
                  className="text-sm font-semibold text-foreground focus-visible:outline-none"
                  data-testid="sign-duplicate-template-vy-heading"
                >
                  {t('vyHeading')}
                </h3>
                {vyState.phase === 'ready' ? (
                  <Badge
                    variant={vyState.source === 'ai' ? 'proposal' : 'outline'}
                    data-testid="sign-duplicate-template-vy-source"
                  >
                    {vyState.source === 'ai' ? t('sourceVy') : t('sourceRules')}
                  </Badge>
                ) : null}
              </div>

              <p className="text-xs text-muted-foreground">{t('vyDescription')}</p>

              {canUseAi ? (
                <AiActionButton
                  type="button"
                  size="sm"
                  variant="secondary"
                  aiModule="sign"
                  blockedReason={null}
                  aria-disabled={busy || undefined}
                  aria-busy={vyLoading || undefined}
                  className={cn('min-h-11', busy && 'opacity-60')}
                  onClick={() => void handleRunVySuggest()}
                  data-testid="sign-duplicate-template-vy-btn"
                >
                  {vyLoading
                    ? t('vyRunningButton')
                    : vyState.phase === 'ready'
                      ? t('vyAgainButton')
                      : t('vyButton')}
                </AiActionButton>
              ) : null}

              {canUseAi && aiOffOrBudgetStop ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="sign-duplicate-template-ai-off"
                >
                  {t('aiOffHint')}
                </p>
              ) : null}

              {vyState.phase === 'error' ? (
                <ErrorText data-testid="sign-duplicate-template-vy-error">
                  {errorMessage(vyState.error) || t('vyFailed')}
                </ErrorText>
              ) : null}

              {vyState.phase === 'ready' && vyState.missing.length === 0 ? (
                <p
                  className="text-xs font-medium text-foreground"
                  data-testid="sign-duplicate-template-vy-none"
                >
                  {t('vyNoneMissing')}
                </p>
              ) : null}

              {vyState.phase === 'ready' && vyState.missing.length > 0 ? (
                <fieldset
                  className="space-y-2"
                  data-testid="sign-duplicate-template-missing"
                >
                  <legend className="text-xs font-medium text-foreground">
                    {t('vyMissingLegend', { count: vyState.missing.length })}
                  </legend>
                  <ul className="space-y-1.5">
                    {vyState.missing.map((field) => {
                      const fieldInputId = `${idPrefix}-missing-${field.fieldKey}`;
                      return (
                        <li
                          key={field.fieldKey}
                          className="flex min-h-11 items-center gap-2.5 rounded-md border border-border px-3"
                        >
                          <Checkbox
                            id={fieldInputId}
                            checked={selectedKeys.has(field.fieldKey)}
                            aria-disabled={busy || undefined}
                            onCheckedChange={(checked) =>
                              handleToggleKey(field.fieldKey, checked === true)
                            }
                            data-testid={`sign-duplicate-template-missing-${field.fieldKey}`}
                          />
                          <Label
                            htmlFor={fieldInputId}
                            className="flex min-h-11 flex-1 cursor-pointer items-center self-stretch text-sm font-normal"
                          >
                            {field.label}
                          </Label>
                          <span className="text-xs text-muted-foreground">
                            {t('pageLabel', { page: String(field.pageNumber) })}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                  <Button
                    type="button"
                    size="sm"
                    aria-disabled={busy || selectedKeys.size === 0 || undefined}
                    aria-busy={applying || undefined}
                    className={cn(
                      'min-h-11',
                      (busy || selectedKeys.size === 0) && 'opacity-60',
                    )}
                    onClick={() => void handleApplySelected()}
                    data-testid="sign-duplicate-template-apply-btn"
                  >
                    {applying
                      ? t('applyingButton')
                      : t('applyButton', { count: selectedKeys.size })}
                  </Button>
                  <p className="text-xs text-muted-foreground">{t('applyHint')}</p>
                </fieldset>
              ) : null}

              {applyError !== null ? (
                <ErrorText data-testid="sign-duplicate-template-apply-error">
                  {errorMessage(applyError) || t('applyFailed')}
                </ErrorText>
              ) : null}

              {appliedCount !== null ? (
                <p
                  className="text-xs font-medium text-foreground"
                  data-testid="sign-duplicate-template-applied"
                >
                  {t('appliedNotice', { count: appliedCount })}
                </p>
              ) : null}
            </section>

            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                aria-disabled={busy || undefined}
                className={cn('min-h-11', busy && 'opacity-60')}
                onClick={() => {
                  if (!busy) onOpenChange(false);
                }}
                data-testid="sign-duplicate-template-close"
              >
                {t('closeButton')}
              </Button>
              <Button
                type="button"
                aria-disabled={busy || undefined}
                className={cn('min-h-11', busy && 'opacity-60')}
                onClick={handleOpenVariantInEditor}
                data-testid="sign-duplicate-template-open-editor"
              >
                {t('openEditorButton')}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
