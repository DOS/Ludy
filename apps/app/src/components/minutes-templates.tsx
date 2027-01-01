// SPDX-License-Identifier: AGPL-3.0-only
// The minutes templates an organization writes (#3578, part 3; workbench #9838; hardening #10070, #11642, #11007): the settings card of an owner or admin. A template is a name and 1 to 8 sections, each a title and a hint for Vy; the keys
// are code's, made by the kernel. Archive only: an archived template is listed read only and a meeting that used it keeps its own copy. The card says in one line that a template is
// layout, not a place for names or personal details, because every member reads the active ones and Vy reads the hints.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import {
  SECTIONS_MAX,
  SECTION_HINT_MAX,
  SECTION_TITLE_MAX,
  TEMPLATES_ACTIVE_MAX,
  TEMPLATE_NAME_MAX,
  cleanTemplateText,
  type MinutesTemplateView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { MinutesTemplatesSmeInstaller } from './meeting-sme-template-gallery.tsx';
import { ErrorText, RowsSkeleton } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { isImeComposing, type ImeKeyboardEventLike } from '../lib/ime.ts';
import {
  TEMPLATES_SEARCH_THRESHOLD,
  capacitySummary,
  codePointLength,
  duplicateSectionTitleIndexes,
  duplicateTemplatePayload,
  filterMinutesTemplates,
  templateCounts,
  type TemplateStatusFilter,
} from '../lib/meeting-settings-workbench.ts';
import { toast } from '../lib/toast.ts';

interface OrgSnapshot {
  orgSlug: string;
  cachedOrgSlug: string;
  orgId: string;
  cacheEpoch: number;
}

function readActiveOrgSlug(): string {
  const slug = getCurrentOrg();
  return typeof slug === 'string' ? slug.trim() : '';
}

function readCachedOrgIdentity(): { orgId: string; slug: string } {
  if (typeof queryClient.getQueryData !== 'function') return { orgId: '', slug: '' };
  try {
    const queryKey = orpc.org.get.queryOptions().queryKey;
    const data = queryClient.getQueryData<{ orgId?: unknown; slug?: unknown }>(queryKey);
    return {
      orgId: typeof data?.orgId === 'string' ? data.orgId.trim() : '',
      slug: typeof data?.slug === 'string' ? data.slug.trim() : '',
    };
  } catch {
    return { orgId: '', slug: '' };
  }
}

function captureOrgSnapshot(): OrgSnapshot {
  const cached = readCachedOrgIdentity();
  return {
    orgSlug: readActiveOrgSlug(),
    cachedOrgSlug: cached.slug,
    orgId: cached.orgId,
    cacheEpoch: getCacheEpoch(queryClient),
  };
}

function didOrgIdentityChange(prev: OrgSnapshot, next: OrgSnapshot): boolean {
  if (prev.cacheEpoch !== next.cacheEpoch) return true;
  if (prev.orgSlug !== next.orgSlug) return true;
  if (prev.orgId !== '' && next.orgId !== prev.orgId) return true;
  if (prev.cachedOrgSlug !== '' && next.cachedOrgSlug !== prev.cachedOrgSlug) return true;
  if (prev.orgSlug === '' && prev.orgId === '' && prev.cachedOrgSlug === '' && (next.orgId !== '' || next.cachedOrgSlug !== '')) {
    return true;
  }
  return false;
}

function isSameOrgSnapshot(origin: OrgSnapshot): boolean {
  return !didOrgIdentityChange(origin, captureOrgSnapshot());
}

const refresh = (origin: OrgSnapshot) => {
  if (!isSameOrgSnapshot(origin)) return;
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.template.key() });
};

const SECTION_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;

function safeTemplateSections(raw: unknown): MinutesTemplateView['sections'] {
  if (!Array.isArray(raw)) return [];
  const out: MinutesTemplateView['sections'] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as { key?: unknown; title?: unknown; hint?: unknown };
    const key = typeof rec.key === 'string' && SECTION_KEY_RE.test(rec.key) ? rec.key : '';
    const title = typeof rec.title === 'string' ? rec.title : '';
    const hint = typeof rec.hint === 'string' ? rec.hint : '';
    out.push({ key, title, hint });
  }
  return out;
}

let draftSectionCount = 0;

// The uid only keys the React row, so a moved or removed section keeps its own DOM nodes; it is never submitted.
function draftSection(fields: Omit<DraftSection, 'uid'>): DraftSection {
  draftSectionCount += 1;
  return { ...fields, uid: `draft-${draftSectionCount}` };
}

function toDraftSections(raw: unknown): DraftSection[] {
  if (!Array.isArray(raw)) return [draftSection({ title: '', hint: '' })];
  const out: DraftSection[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as { key?: unknown; title?: unknown; hint?: unknown };
    const title = typeof rec.title === 'string' ? rec.title : '';
    const hint = typeof rec.hint === 'string' ? rec.hint : '';
    if (typeof rec.key === 'string' && SECTION_KEY_RE.test(rec.key)) {
      out.push(draftSection({ key: rec.key, title, hint }));
    } else {
      out.push(draftSection({ title, hint }));
    }
  }
  return out.length > 0 ? out : [draftSection({ title: '', hint: '' })];
}

function normalizeTemplatesList(raw: unknown): MinutesTemplateView[] {
  if (!Array.isArray(raw)) return [];
  const out: MinutesTemplateView[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Partial<MinutesTemplateView>;
    if (typeof rec.id !== 'string' || rec.id.trim() === '') continue;
    out.push({
      id: rec.id,
      name: typeof rec.name === 'string' ? rec.name : '',
      sections: safeTemplateSections(rec.sections),
      archived: Boolean(rec.archived),
      createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : '',
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : '',
    });
  }
  return out;
}

// Focus the first matching control once React has drawn it: a removed or moved control would otherwise drop the keyboard user back to the top of the page (WCAG 2.4.3).
// Tracks the scheduled rAF handle so unmount, reset, or a newer focus request cancels any stale pending callback.
function useFocusLater() {
  const rafRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const cancelFocus = useCallback(() => {
    if (rafRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current);
      }
      rafRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelFocus();
    };
  }, [cancelFocus]);

  const focusLater = useCallback(
    (...ids: string[]) => {
      cancelFocus();
      if (typeof requestAnimationFrame !== 'function' || typeof document === 'undefined') return;
      const handle = requestAnimationFrame(() => {
        if (rafRef.current !== handle) return;
        rafRef.current = null;
        if (!mountedRef.current) return;
        for (const id of ids) {
          const el = document.getElementById(id);
          if (el && typeof el.focus === 'function') {
            el.focus();
            return;
          }
        }
      });
      rafRef.current = handle;
    },
    [cancelFocus],
  );

  return { focusLater, cancelFocus };
}

interface DraftSection {
  uid: string;
  // Present for a section the template already has (it keeps its key), absent for a new one.
  key?: string;
  title: string;
  hint: string;
}

type SubmittedSection = Omit<DraftSection, 'uid'>;

function TemplateForm({
  template,
  idPrefix,
  submitLabel,
  pending,
  blocked = false,
  autoFocusName = false,
  error,
  extraAction,
  onSubmit,
  onCancel,
}: {
  template: MinutesTemplateView | null;
  idPrefix: string;
  submitLabel: string;
  pending: boolean;
  // Another action on the same template is in flight.
  blocked?: boolean;
  autoFocusName?: boolean;
  error: unknown;
  extraAction?: ReactNode;
  onSubmit: (name: string, sections: SubmittedSection[], onSettled: () => void) => boolean;
  onCancel?: () => void;
}) {
  const t = useTranslations('minutesTemplates');
  const idBase = template?.id ?? 'new';
  const [name, setName] = useState(typeof template?.name === 'string' ? template.name : '');
  const [sections, setSections] = useState<DraftSection[]>(() => toDraftSections(template?.sections));
  const { focusLater } = useFocusLater();
  const composingRef = useRef(false);
  const submittingRef = useRef(false);
  const submitSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      submitSeqRef.current += 1;
      submittingRef.current = false;
      composingRef.current = false;
    };
  }, []);

  const locked = pending || blocked;
  const change = (i: number, patch: Partial<DraftSection>) => {
    if (locked) return;
    setSections((all) => all.map((s, at) => (at === i ? { ...s, ...patch } : s)));
  };
  const move = (i: number, by: -1 | 1) => {
    if (locked) return;
    const j = i + by;
    if (j < 0 || j >= sections.length) return;
    const last = sections.length - 1;
    setSections((all) => {
      if (i < 0 || i >= all.length || j < 0 || j >= all.length) return all;
      const next = [...all];
      [next[i], next[j]] = [next[j] as DraftSection, next[i] as DraftSection];
      return next;
    });
    // The section went to row j: the same button of that row keeps the keyboard user on it, or its twin when it is now the first or the last.
    focusLater(`${idPrefix}-${by === -1 ? (j === 0 ? 'down' : 'up') : j === last ? 'up' : 'down'}-${j}`);
  };
  const remove = (i: number) => {
    if (locked || sections.length <= 1) return;
    const targetIndex = Math.min(i, sections.length - 2);
    setSections((all) => (all.length <= 1 ? all : all.filter((_, at) => at !== i)));
    // The row that takes its place (or the one before, when it was the last).
    focusLater(`${idPrefix}-title-${targetIndex}`);
  };
  const duplicateIndexes = duplicateSectionTitleIndexes(sections);
  const cleanedName = cleanTemplateText(name);
  const nameLength = codePointLength(cleanedName);
  const ready =
    cleanedName !== '' &&
    nameLength <= TEMPLATE_NAME_MAX &&
    sections.length > 0 &&
    sections.length <= SECTIONS_MAX &&
    sections.every((s) => {
      const cleanedTitle = cleanTemplateText(s.title);
      const cleanedHint = cleanTemplateText(s.hint);
      return (
        cleanedTitle !== '' &&
        codePointLength(cleanedTitle) <= SECTION_TITLE_MAX &&
        codePointLength(cleanedHint) <= SECTION_HINT_MAX
      );
    }) &&
    duplicateIndexes.size === 0;
  return (
    <form
      id={`${idPrefix}-form`}
      className="mt-3 space-y-3 rounded-lg border p-3"
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (composingRef.current || isImeComposing(e))) {
          e.preventDefault();
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (composingRef.current || isImeComposing(e as unknown as ImeKeyboardEventLike)) return;
        if (!ready || locked || submittingRef.current) return;
        const normalizedSections: SubmittedSection[] = sections.map((s) => {
          const title = cleanTemplateText(s.title);
          const hint = cleanTemplateText(s.hint);
          return s.key !== undefined ? { key: s.key, title, hint } : { title, hint };
        });
        const seq = ++submitSeqRef.current;
        submittingRef.current = true;
        const started = onSubmit(cleanedName, normalizedSections, () => {
          if (submitSeqRef.current === seq) {
            submittingRef.current = false;
          }
        });
        if (!started && submitSeqRef.current === seq) {
          submittingRef.current = false;
        }
      }}
    >
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={`${idPrefix}-name`} className="text-xs font-medium">
            {t('name')}
          </label>
          <span
            className={`text-xs tabular-nums ${nameLength > TEMPLATE_NAME_MAX ? 'text-destructive' : 'text-muted-foreground'}`}
            id={`${idPrefix}-name-count`}
            data-testid={`mt-name-counter-${idBase}`}
          >
            {nameLength} / {TEMPLATE_NAME_MAX}
          </span>
        </div>
        <Input
          id={`${idPrefix}-name`}
          className="max-md:min-h-11"
          autoFocus={autoFocusName}
          value={name}
          maxLength={TEMPLATE_NAME_MAX}
          disabled={locked}
          aria-invalid={nameLength > TEMPLATE_NAME_MAX || undefined}
          aria-describedby={`${idPrefix}-name-count`}
          onChange={(e) => {
            if (!locked) setName(e.target.value);
          }}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium text-muted-foreground" data-testid="minutes-template-privacy">
          {t('noPersonalData')}
        </p>
        <span className="text-xs tabular-nums text-muted-foreground" data-testid={`mt-sections-counter-${idBase}`}>
          {t('sectionsCounter', { count: String(sections.length), max: String(SECTIONS_MAX) })}
        </span>
      </div>
      <ol className="space-y-3">
        {sections.map((s, i) => {
          const titleLength = codePointLength(cleanTemplateText(s.title));
          const hintLength = codePointLength(cleanTemplateText(s.hint));
          const isDuplicateTitle = duplicateIndexes.has(i);
          return (
            <li key={s.uid} className="space-y-1 rounded border p-2" data-testid="minutes-template-section">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <label htmlFor={`${idPrefix}-title-${i}`} className="text-xs font-medium">
                    {t('sectionTitle', { n: String(i + 1) })}
                  </label>
                  <span id={`${idPrefix}-title-count-${i}`} className={`text-xs tabular-nums ${titleLength > SECTION_TITLE_MAX ? 'text-destructive' : 'text-muted-foreground'}`}>
                    {titleLength} / {SECTION_TITLE_MAX}
                  </span>
                </div>
                <div className="flex gap-1">
                  <Button
                    type="button"
                    id={`${idPrefix}-up-${i}`}
                    size="sm"
                    variant="ghost"
                    className="max-md:min-h-11 max-md:min-w-11"
                    disabled={locked || i === 0}
                    aria-label={t('moveUp', { n: String(i + 1) })}
                    onClick={() => move(i, -1)}
                  >
                    &uarr;
                  </Button>
                  <Button
                    type="button"
                    id={`${idPrefix}-down-${i}`}
                    size="sm"
                    variant="ghost"
                    className="max-md:min-h-11 max-md:min-w-11"
                    disabled={locked || i === sections.length - 1}
                    aria-label={t('moveDown', { n: String(i + 1) })}
                    onClick={() => move(i, 1)}
                  >
                    &darr;
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="max-md:min-h-11 max-md:min-w-11"
                    disabled={locked || sections.length === 1}
                    aria-label={t('removeSectionN', { n: String(i + 1) })}
                    onClick={() => remove(i)}
                  >
                    {t('removeSection')}
                  </Button>
                </div>
              </div>
              <Input
                id={`${idPrefix}-title-${i}`}
                className="max-md:min-h-11"
                value={s.title}
                maxLength={SECTION_TITLE_MAX}
                disabled={locked}
                aria-invalid={isDuplicateTitle || titleLength > SECTION_TITLE_MAX || undefined}
                aria-describedby={isDuplicateTitle ? `${idPrefix}-dup-${i} ${idPrefix}-title-count-${i}` : `${idPrefix}-title-count-${i}`}
                onChange={(e) => change(i, { title: e.target.value })}
              />
              {isDuplicateTitle && (
                <p id={`${idPrefix}-dup-${i}`} className="text-xs text-destructive" role="alert" data-testid="minutes-templates-duplicate-section">
                  {t('duplicateSectionTitle')}
                </p>
              )}
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={`${idPrefix}-hint-${i}`} className="text-xs font-medium text-muted-foreground">
                  {t('sectionHint')}
                </label>
                <span id={`${idPrefix}-hint-count-${i}`} className={`text-xs tabular-nums ${hintLength > SECTION_HINT_MAX ? 'text-destructive' : 'text-muted-foreground'}`}>
                  {hintLength} / {SECTION_HINT_MAX}
                </span>
              </div>
              <Textarea
                id={`${idPrefix}-hint-${i}`}
                value={s.hint}
                maxLength={SECTION_HINT_MAX}
                disabled={locked}
                aria-invalid={hintLength > SECTION_HINT_MAX || undefined}
                aria-describedby={`${idPrefix}-hint-count-${i}`}
                rows={2}
                onChange={(e) => change(i, { hint: e.target.value })}
              />
            </li>
          );
        })}
      </ol>
      {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11 max-md:min-w-11"
          disabled={locked || sections.length >= SECTIONS_MAX}
          onClick={() => {
            if (locked || sections.length >= SECTIONS_MAX) return;
            const nextIndex = sections.length;
            const nextSection = draftSection({ title: '', hint: '' });
            setSections((all) => (all.length >= SECTIONS_MAX ? all : [...all, nextSection]));
            focusLater(`${idPrefix}-title-${nextIndex}`);
          }}
        >
          {t('addSection')}
        </Button>
        <Button type="submit" size="sm" className="max-md:min-h-11 max-md:min-w-11" loading={pending} disabled={!ready || locked}>
          {submitLabel}
        </Button>
        {onCancel && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11 max-md:min-w-11"
            disabled={locked}
            onClick={() => {
              if (!locked) onCancel();
            }}
          >
            {t('cancel')}
          </Button>
        )}
        {extraAction}
      </div>
    </form>
  );
}

function TemplateRow({
  template,
  cardId,
  canDuplicate,
  activeNames,
}: {
  template: MinutesTemplateView;
  cardId: string;
  canDuplicate: boolean;
  activeNames: readonly string[];
}) {
  const t = useTranslations('minutesTemplates');
  const [editing, setEditing] = useState(false);
  const [updateError, setUpdateError] = useState<unknown>(null);
  const [archiveError, setArchiveError] = useState<unknown>(null);
  const [duplicateError, setDuplicateError] = useState<unknown>(null);
  const mountedRef = useRef(true);
  const templateIdRef = useRef(template.id);
  templateIdRef.current = template.id;
  const updateInFlightRef = useRef(false);
  const updateSeqRef = useRef(0);
  const archiveInFlightRef = useRef(false);
  const archiveSeqRef = useRef(0);
  const duplicateInFlightRef = useRef(false);
  const duplicateSeqRef = useRef(0);
  const { focusLater, cancelFocus } = useFocusLater();

  const nameTextId = `${cardId}-mt-name-text-${template.id}`;
  const editId = `${cardId}-mt-edit-${template.id}`;
  const formIdPrefix = `${cardId}-mt-${template.id}`;
  const formNameId = `${formIdPrefix}-name`;
  const sections = safeTemplateSections(template.sections);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      updateSeqRef.current += 1;
      archiveSeqRef.current += 1;
      duplicateSeqRef.current += 1;
      updateInFlightRef.current = false;
      archiveInFlightRef.current = false;
      duplicateInFlightRef.current = false;
      cancelFocus();
    };
  }, [cancelFocus]);

  const update = useMutation({
    mutationFn: (v: {
      templateId: string;
      name: string;
      sections: SubmittedSection[];
      org: OrgSnapshot;
      seq: number;
      onDone: () => void;
    }) => orpc.meetings.template.update.call({ templateId: v.templateId, name: v.name, sections: v.sections }),
    onSuccess: (_data, vars) => {
      refresh(vars.org);
      if (
        !mountedRef.current ||
        updateSeqRef.current !== vars.seq ||
        templateIdRef.current !== vars.templateId ||
        !isSameOrgSnapshot(vars.org)
      ) {
        return;
      }
      setUpdateError(null);
      setEditing(false);
      toast(t('saved'), 'success');
      focusLater(editId);
    },
    onError: (err, vars) => {
      if (
        !mountedRef.current ||
        updateSeqRef.current !== vars.seq ||
        templateIdRef.current !== vars.templateId ||
        !isSameOrgSnapshot(vars.org)
      ) {
        return;
      }
      setUpdateError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (updateSeqRef.current === vars.seq) {
        updateInFlightRef.current = false;
      }
      vars.onDone();
    },
  });

  const archive = useMutation({
    mutationFn: (v: { templateId: string; org: OrgSnapshot; seq: number }) =>
      orpc.meetings.template.archive.call({ templateId: v.templateId }),
    onSuccess: (_data, vars) => {
      refresh(vars.org);
      if (
        !mountedRef.current ||
        archiveSeqRef.current !== vars.seq ||
        templateIdRef.current !== vars.templateId ||
        !isSameOrgSnapshot(vars.org)
      ) {
        return;
      }
      setArchiveError(null);
      setEditing(false);
      toast(t('archivedDone'), 'success');
      // Its Edit and Archive buttons are gone: the focus goes to the template's name.
      focusLater(nameTextId);
    },
    onError: (err, vars) => {
      if (
        !mountedRef.current ||
        archiveSeqRef.current !== vars.seq ||
        templateIdRef.current !== vars.templateId ||
        !isSameOrgSnapshot(vars.org)
      ) {
        return;
      }
      setArchiveError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (archiveSeqRef.current === vars.seq) {
        archiveInFlightRef.current = false;
      }
    },
  });

  const duplicate = useMutation({
    mutationFn: (v: {
      payload: { name: string; sections: Array<{ title: string; hint: string }> };
      org: OrgSnapshot;
      seq: number;
    }) => orpc.meetings.template.create.call(v.payload),
    onSuccess: (_data, vars) => {
      refresh(vars.org);
      if (!mountedRef.current || duplicateSeqRef.current !== vars.seq || !isSameOrgSnapshot(vars.org)) {
        return;
      }
      setDuplicateError(null);
      toast(t('duplicated'), 'success');
    },
    onError: (err, vars) => {
      if (!mountedRef.current || duplicateSeqRef.current !== vars.seq || !isSameOrgSnapshot(vars.org)) {
        return;
      }
      setDuplicateError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (duplicateSeqRef.current === vars.seq) {
        duplicateInFlightRef.current = false;
      }
    },
  });

  const rowInFlight = () => updateInFlightRef.current || archiveInFlightRef.current || duplicateInFlightRef.current;
  const rowBusy = update.isPending || archive.isPending || duplicate.isPending;
  const isEditing = editing && !template.archived;

  useEffect(() => {
    if (template.archived) setEditing(false);
  }, [template.archived]);

  const clearRowErrors = () => {
    setUpdateError(null);
    setArchiveError(null);
    setDuplicateError(null);
  };

  const handleUpdate = (nextName: string, nextSections: SubmittedSection[], onDone: () => void): boolean => {
    if (rowInFlight() || rowBusy || template.archived) return false;
    const org = captureOrgSnapshot();
    const seq = ++updateSeqRef.current;
    updateInFlightRef.current = true;
    clearRowErrors();
    update.mutate({ templateId: template.id, name: nextName, sections: nextSections, org, seq, onDone });
    return true;
  };

  const handleArchive = () => {
    if (rowInFlight() || rowBusy || template.archived) return;
    const org = captureOrgSnapshot();
    const seq = ++archiveSeqRef.current;
    archiveInFlightRef.current = true;
    clearRowErrors();
    archive.mutate({ templateId: template.id, org, seq });
  };

  const handleDuplicate = () => {
    if (rowInFlight() || rowBusy || !canDuplicate || sections.length === 0) return;
    const payload = duplicateTemplatePayload({ name: template.name, sections }, t('copySuffix'), activeNames);
    const org = captureOrgSnapshot();
    const seq = ++duplicateSeqRef.current;
    duplicateInFlightRef.current = true;
    clearRowErrors();
    duplicate.mutate({ payload, org, seq });
  };

  return (
    <li className="py-3" data-testid="minutes-template">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          {/* React renders the name as text: markup typed into it is shown as typed. */}
          <p id={nameTextId} tabIndex={-1} className="text-sm font-medium outline-none">
            {template.name}
          </p>
          <p className="text-xs text-muted-foreground">{t('sectionCount', { count: sections.length })}</p>
        </div>
        {template.archived ? (
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{t('archived')}</Badge>
            {canDuplicate && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11 max-md:min-w-11"
                loading={duplicate.isPending}
                disabled={rowBusy || sections.length === 0}
                aria-describedby={nameTextId}
                data-testid="minutes-templates-duplicate"
                onClick={handleDuplicate}
              >
                {t('duplicate')}
              </Button>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {/* Every row has the same words: the template's name is the button's description, so a screen reader hears which one it is on. */}
            <Button
              id={editId}
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11 max-md:min-w-11"
              aria-expanded={isEditing}
              aria-controls={isEditing ? `${formIdPrefix}-form` : undefined}
              aria-describedby={nameTextId}
              disabled={archive.isPending || duplicate.isPending}
              onClick={() => {
                if (rowInFlight() || rowBusy) return;
                clearRowErrors();
                if (!editing) {
                  focusLater(formNameId);
                }
                setEditing((v) => !v);
              }}
            >
              {t('edit')}
            </Button>
            {canDuplicate && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11 max-md:min-w-11"
                loading={duplicate.isPending}
                disabled={rowBusy || sections.length === 0}
                aria-describedby={nameTextId}
                data-testid="minutes-templates-duplicate"
                onClick={handleDuplicate}
              >
                {t('duplicate')}
              </Button>
            )}
            <ConfirmDialog
              disabled={rowBusy}
              render={
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  loading={archive.isPending}
                  disabled={rowBusy}
                  className="max-md:min-h-11 max-md:min-w-11"
                  aria-describedby={nameTextId}
                >
                  {t('archive')}
                </Button>
              }
              title={t('archiveTitle')}
              description={t('archiveDescription')}
              confirm={t('archiveConfirm')}
              destructive
              onConfirm={handleArchive}
            />
          </div>
        )}
      </div>
      {!isEditing && sections.length > 0 && (
        <ol className="mt-2 list-decimal space-y-0.5 pl-5 text-xs text-muted-foreground">
          {sections.map((s, i) => (
            <li key={s.key || `section-${i + 1}`}>{s.title}</li>
          ))}
        </ol>
      )}
      {archiveError ? <ErrorText>{errorMessage(archiveError)}</ErrorText> : null}
      {duplicateError ? <ErrorText>{errorMessage(duplicateError)}</ErrorText> : null}
      {isEditing && (
        <TemplateForm
          template={template}
          idPrefix={formIdPrefix}
          submitLabel={t('save')}
          pending={update.isPending}
          blocked={archive.isPending || duplicate.isPending}
          error={updateError}
          onSubmit={handleUpdate}
          onCancel={() => {
            if (rowInFlight() || rowBusy) return;
            clearRowErrors();
            setEditing(false);
            focusLater(editId);
          }}
        />
      )}
    </li>
  );
}

function NewTemplate({
  activeCount,
  cardId,
  openButtonId,
  extraAction,
}: {
  activeCount: number;
  cardId: string;
  openButtonId: string;
  extraAction?: ReactNode;
}) {
  const t = useTranslations('minutesTemplates');
  const [open, setOpen] = useState(false);
  const [round, setRound] = useState(0);
  const [createError, setCreateError] = useState<unknown>(null);
  const mountedRef = useRef(true);
  const createInFlightRef = useRef(false);
  const createSeqRef = useRef(0);
  const { focusLater, cancelFocus } = useFocusLater();

  const formIdPrefix = `${cardId}-mt-new`;
  const formNameId = `${formIdPrefix}-name`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      createSeqRef.current += 1;
      createInFlightRef.current = false;
      cancelFocus();
    };
  }, [cancelFocus]);

  const create = useMutation({
    mutationFn: (v: {
      name: string;
      sections: SubmittedSection[];
      org: OrgSnapshot;
      seq: number;
      onDone: () => void;
    }) =>
      orpc.meetings.template.create.call({
        name: v.name,
        sections: v.sections.map(({ title, hint }) => ({ title, hint })),
      }),
    onSuccess: (_data, vars) => {
      refresh(vars.org);
      if (!mountedRef.current || createSeqRef.current !== vars.seq || !isSameOrgSnapshot(vars.org)) {
        return;
      }
      setCreateError(null);
      setOpen(false);
      setRound((r) => r + 1);
      toast(t('created'), 'success');
      focusLater(openButtonId);
    },
    onError: (err, vars) => {
      if (!mountedRef.current || createSeqRef.current !== vars.seq || !isSameOrgSnapshot(vars.org)) {
        return;
      }
      setCreateError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (createSeqRef.current === vars.seq) {
        createInFlightRef.current = false;
      }
      vars.onDone();
    },
  });

  const handleCreate = (nextName: string, nextSections: SubmittedSection[], onDone: () => void): boolean => {
    if (createInFlightRef.current || create.isPending || activeCount >= TEMPLATES_ACTIVE_MAX) return false;
    const org = captureOrgSnapshot();
    const seq = ++createSeqRef.current;
    createInFlightRef.current = true;
    setCreateError(null);
    create.mutate({ name: nextName, sections: nextSections, org, seq, onDone });
    return true;
  };

  if (activeCount >= TEMPLATES_ACTIVE_MAX || !open) {
    return (
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {activeCount >= TEMPLATES_ACTIVE_MAX ? (
          <p className="text-xs text-muted-foreground">{t('limit', { max: String(TEMPLATES_ACTIVE_MAX) })}</p>
        ) : (
          <Button
            id={openButtonId}
            type="button"
            className="max-md:min-h-11 max-md:min-w-11"
            size="sm"
            variant="outline"
            aria-expanded={false}
            onClick={() => {
              setCreateError(null);
              setOpen(true);
              focusLater(formNameId);
            }}
          >
            {t('create')}
          </Button>
        )}
        {extraAction}
      </div>
    );
  }
  return (
    <TemplateForm
      key={round}
      template={null}
      idPrefix={formIdPrefix}
      submitLabel={t('createSubmit')}
      pending={create.isPending}
      autoFocusName
      error={createError}
      extraAction={extraAction}
      onSubmit={handleCreate}
      onCancel={() => {
        if (createInFlightRef.current || create.isPending) return;
        setCreateError(null);
        setOpen(false);
        focusLater(openButtonId);
      }}
    />
  );
}

// Owners and admins only: the commands are theirs (meetings.template.create, update, archive); every member reads the active templates in the meeting's picker.
export function MinutesTemplatesCard() {
  const t = useTranslations('minutesTemplates');
  const tc = useTranslations('common');
  const cardId = useId();
  const titleId = `${cardId}-minutes-templates-title`;
  const filterAllId = `${cardId}-mt-filter-all`;
  const searchId = `${cardId}-mt-search`;
  const newOpenId = `${cardId}-mt-new-open`;
  const retryButtonId = `${cardId}-mt-retry`;

  // Passively subscribe to cached org identity so org switches re-render and reset local workbench state without triggering extra fetches.
  useQuery({ ...orpc.org.get.queryOptions(), enabled: false });
  const list = useQuery(orpc.meetings.template.list.queryOptions({ input: {} }));

  const [statusFilter, setStatusFilter] = useState<TemplateStatusFilter>('all');
  const [query, setQuery] = useState('');
  const [orgGeneration, setOrgGeneration] = useState(0);
  const [retryingList, setRetryingList] = useState(false);
  const [lastListError, setLastListError] = useState<unknown>(null);

  const mountedRef = useRef(true);
  const retryingListRef = useRef(false);
  const retryListReqRef = useRef(0);
  const { focusLater, cancelFocus } = useFocusLater();

  const currentOrg = captureOrgSnapshot();
  const prevOrgRef = useRef<OrgSnapshot>(currentOrg);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      retryListReqRef.current += 1;
      retryingListRef.current = false;
      cancelFocus();
    };
  }, [cancelFocus]);

  useEffect(() => {
    const prev = prevOrgRef.current;
    const next: OrgSnapshot = {
      orgSlug: currentOrg.orgSlug,
      cachedOrgSlug: currentOrg.cachedOrgSlug,
      orgId: currentOrg.orgId,
      cacheEpoch: currentOrg.cacheEpoch,
    };
    if (didOrgIdentityChange(prev, next)) {
      prevOrgRef.current = next;
      cancelFocus();
      retryListReqRef.current += 1;
      retryingListRef.current = false;
      setRetryingList(false);
      setLastListError(null);
      setStatusFilter('all');
      setQuery('');
      setOrgGeneration((g) => g + 1);
    } else if ((prev.orgId === '' && next.orgId !== '') || (prev.cachedOrgSlug === '' && next.cachedOrgSlug !== '')) {
      prevOrgRef.current = next;
    }
  }, [currentOrg.orgSlug, currentOrg.cachedOrgSlug, currentOrg.orgId, currentOrg.cacheEpoch, cancelFocus]);

  useEffect(() => {
    if (list.error) {
      setLastListError(list.error);
    } else if (list.data !== undefined && !list.isFetching) {
      setLastListError(null);
    }
  }, [list.error, list.data, list.isFetching]);

  const handleRetryList = () => {
    if (retryingListRef.current || list.isFetching) return;
    const origin = captureOrgSnapshot();
    const reqId = ++retryListReqRef.current;
    retryingListRef.current = true;
    setLastListError((prev: unknown) => list.error ?? prev);
    setRetryingList(true);
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(list.refetch({ cancelRefetch: false }));
    } catch {
      pending = Promise.resolve({ isError: true });
    }
    void pending
      .then((res) => {
        const failed = Boolean(res && typeof res === 'object' && ('isError' in res ? (res as { isError?: unknown }).isError : false));
        if (mountedRef.current && isSameOrgSnapshot(origin) && retryListReqRef.current === reqId) {
          if (failed) {
            focusLater(retryButtonId);
          } else {
            focusLater(searchId, filterAllId, newOpenId);
          }
        }
      })
      .catch(() => {
        if (mountedRef.current && isSameOrgSnapshot(origin) && retryListReqRef.current === reqId) {
          focusLater(retryButtonId);
        }
      })
      .finally(() => {
        if (retryListReqRef.current === reqId) {
          retryingListRef.current = false;
        }
        if (mountedRef.current && isSameOrgSnapshot(origin) && retryListReqRef.current === reqId) {
          setRetryingList(false);
        }
      });
  };

  const orgChangedInRender = didOrgIdentityChange(prevOrgRef.current, currentOrg);
  const effectiveStatusFilter: TemplateStatusFilter = orgChangedInRender ? 'all' : statusFilter;
  const effectiveQuery = orgChangedInRender ? '' : query;
  const effectiveRetryingList = orgChangedInRender ? false : retryingList;
  const effectiveLastListError = orgChangedInRender ? null : lastListError;
  const effectiveOrgGeneration = orgChangedInRender ? orgGeneration + 1 : orgGeneration;

  const activeListError = list.error ?? (effectiveRetryingList ? effectiveLastListError : null);
  const showListError = Boolean(activeListError);
  const templates = normalizeTemplatesList(list.data?.templates);
  const counts = templateCounts(templates);
  const activeNames = templates.filter((tpl) => !tpl.archived).map((tpl) => tpl.name);
  const capacity = capacitySummary(counts.active, TEMPLATES_ACTIVE_MAX);
  const hasQuery = effectiveQuery.trim() !== '';
  const showStatusFilters = counts.archived > 0 || templates.length >= 2;
  const showSearch = templates.length >= TEMPLATES_SEARCH_THRESHOLD || hasQuery;
  const filtered = filterMinutesTemplates(templates, { status: effectiveStatusFilter, query: effectiveQuery });
  const barTone = capacity.tone === 'full' ? 'bg-destructive' : capacity.tone === 'warning' ? 'bg-warning' : 'bg-primary';
  return (
    <Card role="region" aria-labelledby={titleId} className="block p-4" data-testid="minutes-templates-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={titleId} className="text-sm font-medium text-muted-foreground">
          {t('title')}
        </h2>
        {!list.isLoading && !showListError && (
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={capacity.tone === 'full' ? 'destructive' : 'outline'} data-testid="minutes-templates-capacity-badge">
              {t('capacityBadge', { active: String(counts.active), max: String(TEMPLATES_ACTIVE_MAX) })}
            </Badge>
            <div
              role="progressbar"
              aria-label={t('capacityLabel')}
              aria-valuenow={capacity.used}
              aria-valuemin={0}
              aria-valuemax={capacity.max}
              className="h-1.5 w-20 overflow-hidden rounded-full bg-muted"
              data-testid="minutes-templates-capacity-bar"
            >
              <div className={`h-full rounded-full transition-all ${barTone}`} style={{ width: `${capacity.percent}%` }} />
            </div>
          </div>
        )}
      </div>
      <p className="mt-2 text-sm text-muted-foreground">{t('intro')}</p>
      <p className="mt-1 text-sm font-medium">{t('noPersonalData')}</p>
      {list.isLoading && !showListError ? (
        <RowsSkeleton />
      ) : showListError ? (
        <div className="mt-3 space-y-2" data-testid="minutes-templates-error">
          <div role="alert" aria-live="assertive">
            <ErrorText>{errorMessage(activeListError)}</ErrorText>
          </div>
          <Button
            id={retryButtonId}
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11 max-md:min-w-11"
            loading={effectiveRetryingList || list.isFetching}
            disabled={effectiveRetryingList || list.isFetching}
            data-testid="minutes-templates-retry"
            onClick={handleRetryList}
          >
            {tc('retry')}
          </Button>
        </div>
      ) : (
        <>
          {templates.length > 0 && (showStatusFilters || showSearch) && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              {showStatusFilters && (
                <div role="group" aria-label={t('filterLabel')} className="flex flex-wrap items-center gap-1.5" data-testid="minutes-templates-filters">
                  <Button
                    id={filterAllId}
                    type="button"
                    size="sm"
                    variant={effectiveStatusFilter === 'all' ? 'secondary' : 'outline'}
                    aria-pressed={effectiveStatusFilter === 'all'}
                    className="max-md:min-h-11 max-md:min-w-11"
                    data-testid="minutes-templates-filter-all"
                    onClick={() => setStatusFilter('all')}
                  >
                    {t('filterAll', { count: String(counts.total) })}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={effectiveStatusFilter === 'active' ? 'secondary' : 'outline'}
                    aria-pressed={effectiveStatusFilter === 'active'}
                    className="max-md:min-h-11 max-md:min-w-11"
                    data-testid="minutes-templates-filter-active"
                    onClick={() => setStatusFilter('active')}
                  >
                    {t('filterActive', { count: String(counts.active) })}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={effectiveStatusFilter === 'archived' ? 'secondary' : 'outline'}
                    aria-pressed={effectiveStatusFilter === 'archived'}
                    className="max-md:min-h-11 max-md:min-w-11"
                    data-testid="minutes-templates-filter-archived"
                    onClick={() => setStatusFilter('archived')}
                  >
                    {t('filterArchived', { count: String(counts.archived) })}
                  </Button>
                </div>
              )}
              {showSearch && (
                <div className="flex flex-wrap items-center gap-2">
                  <label htmlFor={searchId} className="sr-only">
                    {t('searchLabel')}
                  </label>
                  <Input
                    id={searchId}
                    type="search"
                    className="w-56 max-w-full max-md:min-h-11"
                    placeholder={t('searchPlaceholder')}
                    value={effectiveQuery}
                    onChange={(e) => setQuery(e.target.value)}
                    data-testid="minutes-templates-search"
                  />
                  {hasQuery && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11 max-md:min-w-11"
                      data-testid="minutes-templates-search-clear"
                      onClick={() => {
                        setQuery('');
                        focusLater(searchId, filterAllId, newOpenId);
                      }}
                    >
                      {t('clearSearch')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
          {templates.length === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground">{t('empty')}</p>
          ) : filtered.length === 0 ? (
            <div
              className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-xs text-muted-foreground"
              data-testid="minutes-templates-filter-empty"
            >
              <span>{t('filterEmpty')}</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11 max-md:min-w-11"
                data-testid="minutes-templates-filter-reset"
                onClick={() => {
                  setStatusFilter('all');
                  setQuery('');
                  focusLater(searchId, filterAllId, newOpenId);
                }}
              >
                {t('filterReset')}
              </Button>
            </div>
          ) : (
            <ul className="mt-3 divide-y">
              {filtered.map((tpl) => (
                <TemplateRow
                  key={`${effectiveOrgGeneration}:${tpl.id}`}
                  template={tpl}
                  cardId={cardId}
                  canDuplicate={counts.active < TEMPLATES_ACTIVE_MAX}
                  activeNames={activeNames}
                />
              ))}
            </ul>
          )}
          <NewTemplate
            key={effectiveOrgGeneration}
            activeCount={counts.active}
            cardId={cardId}
            openButtonId={newOpenId}
            extraAction={
              <MinutesTemplatesSmeInstaller
                existingTemplates={templates}
                activeCount={counts.active}
                orgGeneration={effectiveOrgGeneration}
              />
            }
          />
        </>
      )}
    </Card>
  );
}
