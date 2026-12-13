// SPDX-License-Identifier: AGPL-3.0-only
// Save a sent, in progress or completed contract as a reusable template (eSign Slice 74, #8404).
// The template keeps the envelope's documents, signer roles and field layout (server side copy through
// createTemplate with sourceEnvelopeId). After saving, Vy's existing template field check can point out common fields
// the template lacks; nothing is added until the person ticks the fields and confirms. Works fully with AI off: the
// check then returns the rule-based field set. #8426: the person reviews or clears the copied invite subject and
// message, Vy's check gets a neutral title (no counterparty name), and saving opens the new template.
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';
import { isConfidentialSignSourceKind } from '../../lib/sign-zalo-handoff.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { ErrorText } from '../ui.tsx';

export const SAVE_AS_TEMPLATE_TITLE_MAX = 300;
export const SAVE_AS_TEMPLATE_DESCRIPTION_MAX = 2000;
// The template create schema's limits for the invite subject and message.
export const SAVE_AS_TEMPLATE_SUBJECT_MAX = 300;
export const SAVE_AS_TEMPLATE_MESSAGE_MAX = 5000;

const SAVE_AS_TEMPLATE_STATUSES: ReadonlySet<string> = new Set(['sent', 'in_progress', 'completed']);

/**
 * Who sees "Save as template": a member who can write (not a viewer), on a sent, in progress or completed envelope
 * that is not an HR contract or meeting minutes (the server refuses those kinds with 403, so the action is hidden).
 */
export function isSaveAsTemplateEligible(input: {
  status: string | null | undefined;
  sourceKind: string | null | undefined;
  canWrite: boolean;
}): boolean {
  if (!input.canWrite) return false;
  if (!input.status || !SAVE_AS_TEMPLATE_STATUSES.has(input.status)) return false;
  return !isConfidentialSignSourceKind(input.sourceKind ?? '');
}

export type SaveAsTemplateErrorKind = 'forbidden' | 'limit' | 'notActive' | 'other';

function errorCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && code !== 'FORBIDDEN' && code !== 'BAD_REQUEST') return code;
  const data = (error as { data?: { code?: unknown } }).data;
  if (typeof data?.code === 'string') return data.code;
  return typeof code === 'string' ? code : null;
}

/** Sorts a createTemplate failure into the messages the dialog shows. */
export function classifySaveAsTemplateError(error: unknown): SaveAsTemplateErrorKind {
  const code = errorCodeOf(error);
  const status =
    error && typeof error === 'object' && typeof (error as { status?: unknown }).status === 'number'
      ? (error as { status: number }).status
      : null;
  if (code && /LIMIT/u.test(code)) return 'limit';
  if (status === 413) return 'limit';
  // The server only copies a sent, in progress or completed envelope (#8426); a draft, voided or expired one is refused.
  if (code === 'SIGN_ENVELOPE_NOT_ACTIVE') return 'notActive';
  if (status === 403 || code === 'SIGN_FORBIDDEN' || code === 'FORBIDDEN') return 'forbidden';
  return 'other';
}

/** The default template title, capped to the server's limit. */
export function buildSaveAsTemplateTitle(formatted: string): string {
  const trimmed = formatted.trim();
  return trimmed.length <= SAVE_AS_TEMPLATE_TITLE_MAX ? trimmed : trimmed.slice(0, SAVE_AS_TEMPLATE_TITLE_MAX).trimEnd();
}

/**
 * The reviewed invite subject or message sent with createTemplate: trimmed and capped; an empty box sends null, so the
 * template keeps none of the envelope's text (it can name the counterparty, #8426).
 */
export function reviewedTemplateText(value: string, max: number): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max).trimEnd();
}

export interface SaveAsTemplateFieldLike {
  fieldKey?: string | null | undefined;
  fieldType: string;
  label?: string | null | undefined;
  templateRoleId?: string | null | undefined;
}

export interface SaveAsTemplateRoleLike {
  id: string;
  signerRole: string;
  fixedUserId?: string | null | undefined;
}

/**
 * The role suggested fields are added to: the outside party's role (a signer with no fixed member), else the first
 * role that is not a CC copy. The field check uses the same role, so it lists what that role still lacks.
 */
export function pickSuggestionTargetRole<R extends SaveAsTemplateRoleLike>(roles: readonly R[]): R | null {
  return (
    roles.find((role) => role.signerRole !== 'cc' && !role.fixedUserId) ??
    roles.find((role) => role.signerRole !== 'cc') ??
    null
  );
}

export interface SaveAsTemplateSuggestion {
  fieldKey: string;
  fieldType: 'signature' | 'initials' | 'stamp' | 'date' | 'text' | 'number' | 'checkbox';
  pageNumber: number;
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
  label: string;
  required: boolean;
  confidence: number | null;
  proposedByAi: boolean;
}

const SINGLE_PER_TEMPLATE_TYPES: ReadonlySet<string> = new Set(['signature', 'initials', 'stamp', 'date']);

function normalizeKey(value: string | null | undefined): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
}

/**
 * Suggested fields the template does not have yet: a suggestion is already covered when a field has the same key or
 * label, or, for a signature, initials, stamp or date suggestion, when a field of that type exists for the role the
 * suggestion would go to (`targetRoleId`, #8426): one party's signature never hides the other party's missing one.
 * Without a target role, a field of that type on any role counts. A signature, initials, stamp or date suggestion whose
 * key only another role's field uses is still missing for the target role: it comes back under a new unique key
 * (`<key>_2`, `<key>_3`...), since field keys are unique across the template (#8486).
 */
export function missingSuggestedTemplateFields<T extends SaveAsTemplateSuggestion>(
  existing: readonly SaveAsTemplateFieldLike[],
  suggestions: readonly T[],
  targetRoleId?: string | null,
): T[] {
  const keys = new Set<string>();
  const labels = new Set<string>();
  // Keys, labels and types of the target role's fields (every field when there is no target role).
  const roleKeys = new Set<string>();
  const roleLabels = new Set<string>();
  const types = new Set<string>();
  for (const field of existing) {
    const key = normalizeKey(field.fieldKey);
    if (key) keys.add(key);
    const label = normalizeKey(field.label);
    if (label) labels.add(label);
    if (!targetRoleId || field.templateRoleId === targetRoleId) {
      if (key) roleKeys.add(key);
      if (label) roleLabels.add(label);
      types.add(field.fieldType);
    }
  }
  // Every key already taken, so a new key never collides with a field or another suggestion.
  const taken = new Set<string>(keys);
  for (const suggestion of suggestions) {
    const key = normalizeKey(suggestion.fieldKey);
    if (key) taken.add(key);
  }
  const seen = new Set<string>();
  const out: T[] = [];
  for (const suggestion of suggestions) {
    const key = normalizeKey(suggestion.fieldKey);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const perRole = SINGLE_PER_TEMPLATE_TYPES.has(suggestion.fieldType);
    if (perRole ? roleKeys.has(key) : keys.has(key)) continue;
    const label = normalizeKey(suggestion.label);
    // A signature, initials, stamp or date labelled like another role's field ("Chữ ký") is still missing here.
    if (label && (perRole ? roleLabels : labels).has(label)) continue;
    if (perRole && types.has(suggestion.fieldType)) continue;
    if (keys.has(key)) {
      const fieldKey = uniqueSuggestedFieldKey(suggestion.fieldKey, taken);
      if (!fieldKey) continue;
      taken.add(normalizeKey(fieldKey));
      out.push({ ...suggestion, fieldKey });
      continue;
    }
    out.push(suggestion);
  }
  return out;
}

/** `<base>_<n>` for the first n from 2 not yet taken (normalized), within the 64-character field key limit. */
function uniqueSuggestedFieldKey(base: string, taken: ReadonlySet<string>): string | null {
  const stem = base.slice(0, 60);
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${stem}_${String(n)}`;
    if (!taken.has(normalizeKey(candidate))) return candidate;
  }
  return null;
}

/**
 * The picks to add, with keys checked again against the fields read just before saving (#8552): the checklist was
 * built from an earlier read, so a field added meanwhile (or an earlier apply) may already hold a pick's key or its
 * `<key>_<n>`. A clashing pick gets the next free `<key>_<n>` from its stem (a trailing `_<n>` dropped); a pick with no
 * free key left is skipped. Field keys are unique across the template, so a clash would refuse the whole set.
 */
export function rekeyPicksAgainstFields<T extends Pick<SaveAsTemplateSuggestion, 'fieldKey'>>(
  freshFields: readonly Pick<SaveAsTemplateFieldLike, 'fieldKey'>[],
  picks: readonly T[],
): T[] {
  const taken = new Set<string>();
  for (const field of freshFields) {
    const key = normalizeKey(field.fieldKey);
    if (key) taken.add(key);
  }
  const out: T[] = [];
  for (const pick of picks) {
    const key = normalizeKey(pick.fieldKey);
    if (key && !taken.has(key)) {
      taken.add(key);
      out.push(pick);
      continue;
    }
    const stem = pick.fieldKey.replace(/_\d+$/u, '') || pick.fieldKey;
    const fieldKey = stem ? uniqueSuggestedFieldKey(stem, taken) : null;
    if (!fieldKey) continue;
    taken.add(normalizeKey(fieldKey));
    out.push({ ...pick, fieldKey });
  }
  return out;
}

/** True when a reviewed invite text is longer than the server keeps, so saving cuts it (the hint says so). */
export function templateTextOverLimit(value: string, max: number): boolean {
  return value.trim().length > max;
}

/**
 * Keeps a suggested field on the first document and inside the page: the page is clamped to that document's page count
 * (when known) and the box to the [0, 1) range the field schema accepts, so one off-page suggestion never makes the
 * server refuse the whole field set.
 */
export function placeSuggestedField(
  field: Pick<SaveAsTemplateSuggestion, 'pageNumber' | 'xNorm' | 'yNorm' | 'wNorm' | 'hNorm'>,
  firstDocPageCount: number | null | undefined,
): { pageNumber: number; xNorm: number; yNorm: number; wNorm: number; hNorm: number } {
  const finite = (value: number, fallback: number) => (Number.isFinite(value) ? value : fallback);
  const maxPage = firstDocPageCount && firstDocPageCount > 0 ? Math.floor(firstDocPageCount) : null;
  let pageNumber = Math.max(1, Math.floor(finite(field.pageNumber, 1)));
  if (maxPage !== null) pageNumber = Math.min(pageNumber, maxPage);
  const wNorm = Math.min(0.9, Math.max(0.01, finite(field.wNorm, 0.2)));
  const hNorm = Math.min(0.9, Math.max(0.01, finite(field.hNorm, 0.05)));
  const xNorm = Math.min(1 - wNorm, Math.max(0, finite(field.xNorm, 0)));
  const yNorm = Math.min(1 - hNorm, Math.max(0, finite(field.yNorm, 0)));
  return { pageNumber, xNorm, yNorm, wNorm, hNorm };
}

export interface SaveAsTemplateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  envelopeId: string;
  envelopeTitle: string;
  routingMode: 'sequential' | 'parallel';
  signerCount: number;
  fieldCount: number;
  /** The envelope's invite subject and message, shown for review: the template copies them unless cleared. */
  envelopeSubject?: string | null | undefined;
  envelopeMessage?: string | null | undefined;
  /** Whether this member may ask Vy; the rule-based check still runs through the same call when AI is off. */
  canUseAi?: boolean | undefined;
  onSaved: (result: { templateId: string }) => void;
  /** Opens the template just saved (a deep link to it on the templates page). */
  onOpenTemplate: (templateId: string) => void;
}

type CheckState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'ready'; source: 'ai' | 'deterministic'; missing: SaveAsTemplateSuggestion[] }
  | { phase: 'error'; error: unknown };

export function SaveAsTemplateDialog({
  open,
  onOpenChange,
  envelopeId,
  envelopeTitle,
  routingMode,
  signerCount,
  fieldCount,
  envelopeSubject,
  envelopeMessage,
  canUseAi = true,
  onSaved,
  onOpenTemplate,
}: SaveAsTemplateDialogProps) {
  const t = useTranslations('sign.saveAsTemplate');
  const common = useTranslations('common');
  const locale = useLocale();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const aiAvailability = useAiAvailability('sign');
  const idPrefix = useId();
  const wasOpenRef = useRef(false);
  const submittingRef = useRef(false);
  const queryClient = useQueryClient();

  const [title, setTitle] = useState(() => buildSaveAsTemplateTitle(t('defaultTitle', { title: envelopeTitle })));
  const [description, setDescription] = useState('');
  const [subject, setSubject] = useState(() => envelopeSubject ?? '');
  const [message, setMessage] = useState(() => envelopeMessage ?? '');
  const [titleError, setTitleError] = useState(false);
  // Keep the raw error and turn it into text while rendering, so a language switch re-translates it.
  const [submitError, setSubmitError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const [savedTemplateId, setSavedTemplateId] = useState<string | null>(null);
  const [check, setCheck] = useState<CheckState>({ phase: 'idle' });
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(new Set());
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<unknown>(null);
  const [appliedCount, setAppliedCount] = useState<number | null>(null);
  // A prefilled invite message longer than the cap is cut on save
  // (reviewedTemplateText); say so instead of trimming silently.
  const messageTooLong = templateTextOverLimit(message, SAVE_AS_TEMPLATE_MESSAGE_MAX);

  // Reset only on the closed to open transition, so a background refetch never wipes what the person typed.
  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!opening) return;
    setTitle(buildSaveAsTemplateTitle(t('defaultTitle', { title: envelopeTitle })));
    setDescription('');
    setSubject(envelopeSubject ?? '');
    setMessage(envelopeMessage ?? '');
    setTitleError(false);
    setSubmitError(null);
    setSavedTemplateId(null);
    setCheck({ phase: 'idle' });
    setSelectedKeys(new Set());
    setApplyError(null);
    setAppliedCount(null);
  }, [open, envelopeTitle, envelopeSubject, envelopeMessage, t]);

  const busy = submitting || applying || check.phase === 'loading';

  const submitErrorText = useMemo(() => {
    if (submitError === null) return null;
    const kind = classifySaveAsTemplateError(submitError);
    if (kind === 'forbidden') return t('errorForbidden');
    if (kind === 'limit') return t('errorLimit');
    if (kind === 'notActive') return t('errorNotActive');
    return errorMessage(submitError) || t('errorGeneric');
  }, [submitError, t]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // A ref, not state: a fast double Enter must never create two templates.
    if (submittingRef.current || submitting || savedTemplateId) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setTitleError(true);
      return;
    }
    setTitleError(false);
    setSubmitError(null);
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const trimmedDescription = description.trim();
      const res = await signApi.createTemplate({
        title: trimmedTitle.slice(0, SAVE_AS_TEMPLATE_TITLE_MAX),
        description: trimmedDescription ? trimmedDescription.slice(0, SAVE_AS_TEMPLATE_DESCRIPTION_MAX) : null,
        routingMode,
        sourceEnvelopeId: envelopeId,
        copyRolesAndFields: true,
        // Always sent, so the template keeps only what the person reviewed here (null clears the envelope's text).
        subject: reviewedTemplateText(subject, SAVE_AS_TEMPLATE_SUBJECT_MAX),
        message: reviewedTemplateText(message, SAVE_AS_TEMPLATE_MESSAGE_MAX),
      });
      setSavedTemplateId(res.templateId);
      onSaved({ templateId: res.templateId });
    } catch (err) {
      setSubmitError(err);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const runCheck = async () => {
    if (!savedTemplateId || check.phase === 'loading') return;
    setCheck({ phase: 'loading' });
    setApplyError(null);
    setAppliedCount(null);
    try {
      const [suggested, detail] = await Promise.all([
        // omitTitle: the saved title often names the counterparty, so Vy gets a neutral title instead (#8426).
        signApi.suggestTemplateFields({ templateId: savedTemplateId, language, omitTitle: true }),
        signApi.getTemplate(savedTemplateId),
      ]);
      // AI output is tainted: it only fills a checklist; the person picks what to add. Checked against the role the
      // picks are added to, so a signature or date the outside party lacks still shows.
      const targetRole = pickSuggestionTargetRole(detail.roles);
      const missing = missingSuggestedTemplateFields(detail.fields, suggested.fields, targetRole?.id ?? null);
      setSelectedKeys(new Set());
      setCheck({ phase: 'ready', source: suggested.source, missing });
    } catch (err) {
      setCheck({ phase: 'error', error: err });
    }
  };

  const applySelected = async () => {
    if (!savedTemplateId || check.phase !== 'ready' || applying) return;
    const picked = check.missing.filter((field) => selectedKeys.has(field.fieldKey));
    if (picked.length === 0) return;
    setApplying(true);
    setApplyError(null);
    try {
      // setTemplateFields replaces the whole set, so read the saved fields first and send them back with the picks.
      const detail = await signApi.getTemplate(savedTemplateId);
      // Prefer the outside party's role (no fixed member); a template of members only falls back to its first signer.
      const targetRole = pickSuggestionTargetRole(detail.roles);
      const firstDocPageCount =
        detail.documents?.find((doc) => doc.docIndex === 1)?.pageCount ?? detail.template.pageCount;
      if (!targetRole) {
        setApplyError(new Error(t('applyNoRole')));
        return;
      }
      const toAdd = rekeyPicksAgainstFields(detail.fields, picked);
      await signApi.setTemplateFields(savedTemplateId, [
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
          fieldKey: field.fieldKey,
          fieldType: field.fieldType,
          ...placeSuggestedField(field, firstDocPageCount),
          label: field.label,
          required: field.required,
          fontSizePt: null,
        })),
      ]);
      void queryClient.invalidateQueries({ queryKey: ['sign', 'templates'] });
      setAppliedCount(toAdd.length);
      setCheck({
        phase: 'ready',
        source: check.source,
        missing: check.missing.filter((field) => !selectedKeys.has(field.fieldKey)),
      });
      setSelectedKeys(new Set());
    } catch (err) {
      setApplyError(err);
    } finally {
      setApplying(false);
    }
  };

  const toggleKey = (key: string, checked: boolean) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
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
        data-testid="sign-save-as-template-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        {savedTemplateId === null ? (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4" noValidate>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary" data-testid="sign-save-as-template-role-count">
                {t('rolesCount', { count: signerCount })}
              </Badge>
              <Badge variant="outline" data-testid="sign-save-as-template-field-count">
                {t('fieldsCount', { count: fieldCount })}
              </Badge>
            </div>
            <p className="text-sm text-muted-foreground">{t('keepsHint')}</p>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-title`}>{t('titleLabel')}</Label>
              <Input
                id={`${idPrefix}-title`}
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  if (titleError) setTitleError(false);
                }}
                maxLength={SAVE_AS_TEMPLATE_TITLE_MAX}
                disabled={submitting}
                required
                aria-invalid={titleError || undefined}
                aria-describedby={titleError ? `${idPrefix}-title-error` : undefined}
                data-testid="sign-save-as-template-title"
              />
              {titleError ? <ErrorText id={`${idPrefix}-title-error`}>{t('titleRequired')}</ErrorText> : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-description`}>{t('descriptionLabel')}</Label>
              <Textarea
                id={`${idPrefix}-description`}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={SAVE_AS_TEMPLATE_DESCRIPTION_MAX}
                rows={3}
                placeholder={t('descriptionPlaceholder')}
                disabled={submitting}
                data-testid="sign-save-as-template-description"
              />
            </div>

            <fieldset className="space-y-3 rounded-md border border-border p-3">
              <legend className="px-1 text-sm font-medium text-foreground">{t('inviteLegend')}</legend>
              <p id={`${idPrefix}-invite-hint`} className="text-sm text-muted-foreground">
                {t('inviteHint')}
              </p>
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-subject`}>{t('subjectLabel')}</Label>
                <Input
                  id={`${idPrefix}-subject`}
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  maxLength={SAVE_AS_TEMPLATE_SUBJECT_MAX}
                  disabled={submitting}
                  aria-describedby={`${idPrefix}-invite-hint`}
                  data-testid="sign-save-as-template-subject"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-message`}>{t('messageLabel')}</Label>
                <Textarea
                  id={`${idPrefix}-message`}
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  maxLength={SAVE_AS_TEMPLATE_MESSAGE_MAX}
                  rows={3}
                  disabled={submitting}
                  aria-describedby={
                    messageTooLong ? `${idPrefix}-invite-hint ${idPrefix}-message-too-long` : `${idPrefix}-invite-hint`
                  }
                  data-testid="sign-save-as-template-message"
                />
                {messageTooLong ? (
                  <p
                    id={`${idPrefix}-message-too-long`}
                    className="text-sm text-warning"
                    data-testid="sign-save-as-template-message-too-long"
                  >
                    {t('messageTooLongHint', { max: String(SAVE_AS_TEMPLATE_MESSAGE_MAX) })}
                  </p>
                ) : null}
              </div>
              {subject || message ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={submitting}
                  className="max-md:min-h-11"
                  onClick={() => {
                    setSubject('');
                    setMessage('');
                    // The button unmounts once both boxes are empty: keep keyboard focus in the form.
                    document.getElementById(`${idPrefix}-subject`)?.focus();
                  }}
                  data-testid="sign-save-as-template-clear-invite"
                >
                  {t('clearInviteButton')}
                </Button>
              ) : null}
            </fieldset>

            {submitErrorText ? (
              <Alert variant="destructive" data-testid="sign-save-as-template-error">
                <AlertDescription>{submitErrorText}</AlertDescription>
              </Alert>
            ) : null}

            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={submitting}
                className="max-md:min-h-11"
                onClick={() => onOpenChange(false)}
              >
                {common('cancel')}
              </Button>
              <Button
                type="submit"
                loading={submitting}
                disabled={submitting}
                className="max-md:min-h-11"
                data-testid="sign-save-as-template-submit"
              >
                {submitting ? t('submittingLabel') : t('submitLabel')}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="space-y-4" data-testid="sign-save-as-template-saved">
            <Alert role="status">
              <AlertDescription>{t('savedNotice')}</AlertDescription>
            </Alert>

            <section className="space-y-2" aria-labelledby={`${idPrefix}-check-heading`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id={`${idPrefix}-check-heading`} className="text-sm font-semibold text-foreground">
                  {t('checkHeading')}
                </h3>
                {check.phase === 'ready' ? (
                  <Badge
                    variant={check.source === 'ai' ? 'proposal' : 'outline'}
                    data-testid="sign-save-as-template-check-source"
                  >
                    {check.source === 'ai' ? t('sourceVy') : t('sourceRules')}
                  </Badge>
                ) : null}
              </div>
              <p className="text-sm text-muted-foreground">{t('checkDescription')}</p>

              {canUseAi ? (
                <AiActionButton
                  type="button"
                  size="sm"
                  variant="secondary"
                  aiModule="sign"
                  // The screen decides: with AI off or the budget spent the server still answers with the rule-based
                  // field set, so the check must stay usable (the hint below says which one runs).
                  blockedReason={null}
                  className="max-md:min-h-11"
                  loading={check.phase === 'loading'}
                  disabled={busy}
                  onClick={() => void runCheck()}
                  data-testid="sign-save-as-template-check-btn"
                >
                  {check.phase === 'ready' ? t('checkAgainButton') : t('checkButton')}
                </AiActionButton>
              ) : null}
              {canUseAi && (aiAvailability.status === 'off' || aiAvailability.status === 'budgetStop') ? (
                <p className="text-sm text-muted-foreground" data-testid="sign-save-as-template-ai-off">
                  {t('aiOffHint')}
                </p>
              ) : null}

              {check.phase === 'error' ? (
                <ErrorText>{errorMessage(check.error) || t('checkFailed')}</ErrorText>
              ) : null}

              {check.phase === 'ready' && check.missing.length === 0 ? (
                <p className="text-sm text-foreground" data-testid="sign-save-as-template-check-none">
                  {t('checkNoneMissing')}
                </p>
              ) : null}

              {check.phase === 'ready' && check.missing.length > 0 ? (
                <fieldset className="space-y-1.5" data-testid="sign-save-as-template-missing">
                  <legend className="text-sm text-foreground">
                    {t('checkMissingLegend', { count: check.missing.length })}
                  </legend>
                  <ul className="space-y-1">
                    {check.missing.map((field) => {
                      const id = `${idPrefix}-missing-${field.fieldKey}`;
                      return (
                        <li
                          key={field.fieldKey}
                          className="flex min-h-11 items-center gap-2.5 rounded-md border border-border px-3 md:min-h-9"
                        >
                          <Checkbox
                            id={id}
                            checked={selectedKeys.has(field.fieldKey)}
                            disabled={applying}
                            onCheckedChange={(checked) => toggleKey(field.fieldKey, checked === true)}
                            data-testid={`sign-save-as-template-missing-${field.fieldKey}`}
                          />
                          <Label
                            htmlFor={id}
                            className="flex min-h-11 flex-1 cursor-pointer items-center self-stretch text-sm font-normal md:min-h-9"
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
                    className="max-md:min-h-11"
                    loading={applying}
                    disabled={applying || selectedKeys.size === 0}
                    onClick={() => void applySelected()}
                    data-testid="sign-save-as-template-apply-btn"
                  >
                    {t('applyButton', { count: selectedKeys.size })}
                  </Button>
                  <p className="text-xs text-muted-foreground">{t('applyHint')}</p>
                </fieldset>
              ) : null}

              {applyError !== null ? (
                <ErrorText>{errorMessage(applyError) || t('applyFailed')}</ErrorText>
              ) : null}
              {/* Always mounted so screen readers announce the text when it appears. */}
              <p className="text-sm text-foreground empty:hidden" role="status" data-testid="sign-save-as-template-applied">
                {appliedCount !== null ? t('appliedNotice', { count: appliedCount }) : ''}
              </p>
            </section>

            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                className="max-md:min-h-11"
                onClick={() => onOpenChange(false)}
              >
                {common('close')}
              </Button>
              <Button
                type="button"
                disabled={busy}
                className="max-md:min-h-11"
                onClick={() => {
                  onOpenChange(false);
                  onOpenTemplate(savedTemplateId);
                }}
                data-testid="sign-save-as-template-open-template"
              >
                {t('openTemplateButton')}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
