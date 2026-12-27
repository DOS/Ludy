// SPDX-License-Identifier: AGPL-3.0-only
// Web Meeting Playbooks & Custom Note Templates Studio UI (#12575):
// - MeetingRecordPlaybookPicker: pre-recording playbook selector + Studio button beside record-template.
// - MeetingRecordPlaybookChecklist: live tickable checklist card during recording (zero RPCs on tick, AI-off outline copy).
// - MeetingPlaybookStudio: compact Summary-tab card for non-viewer users with cues, outline copy, Ludy deep-links,
//   recorder-only base template apply (meetings.setTemplate), ADR-0047-safe Vy drawer handoff, and Custom Studio modal.
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale } from 'use-intl';
import {
  MEETING_SUMMARY_TEMPLATES,
  SUMMARY_TEMPLATE_SECTIONS,
  type BuiltInSummaryTemplate,
  type MeetingSummaryTemplate,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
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
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { dispatchOpenVyDrawer } from '../lib/home-vy.ts';
import {
  CUSTOM_PLAYBOOKS_MAX,
  PLAYBOOK_ALLOWED_LINK_PATHS,
  PLAYBOOK_CUES_MAX,
  PLAYBOOK_CUE_TEXT_MAX,
  PLAYBOOK_DESCRIPTION_MAX,
  PLAYBOOK_HEADINGS_MAX,
  PLAYBOOK_HEADING_TEXT_MAX,
  PLAYBOOK_LINKS_MAX,
  PLAYBOOK_TITLE_MAX,
  buildMeetingPlaybooksStorageKey,
  buildPlaybookVyPrompt,
  deleteCustomMeetingPlaybook,
  filterPlaybookLinksByModules,
  formatPlaybookOutline,
  getBuiltInPlaybooks,
  getMeetingPlaybooksCopy,
  getPlaybookLinkLabel,
  matchDefaultPlaybookForTemplate,
  parsePlaybookLines,
  readCustomMeetingPlaybooks,
  resolvePlaybookLocale,
  saveCustomMeetingPlaybook,
  subscribeMeetingPlaybooksSignOut,
  type MeetingPlaybook,
  type PlaybookLinkPath,
  type PlaybookLocale,
} from '../lib/meeting-playbooks.ts';
import { copyPlainText } from '../lib/open-actions-filters.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { MeetingSmeTemplateBar } from './meeting-sme-template-gallery.tsx';
import { ErrorText } from './ui.tsx';

const COPY_RESET_MS = 2_000;

function useScopedPlaybooks(
  orgSlug: string | null | undefined,
  userId: string | null | undefined,
  locale: PlaybookLocale,
  options?: {
    readonly onSignedOut?: (() => void) | undefined;
    readonly onScopeChange?: (() => void) | undefined;
  },
) {
  const storageKey = useMemo(() => buildMeetingPlaybooksStorageKey(orgSlug, userId), [orgSlug, userId]);
  const [trackedKey, setTrackedKey] = useState<string | null>(storageKey);
  const [customPlaybooks, setCustomPlaybooks] = useState<readonly MeetingPlaybook[]>(() =>
    storageKey !== null ? readCustomMeetingPlaybooks(orgSlug, userId) : [],
  );
  const onSignedOutRef = useRef(options?.onSignedOut);
  onSignedOutRef.current = options?.onSignedOut;
  const onScopeChangeRef = useRef(options?.onScopeChange);
  onScopeChangeRef.current = options?.onScopeChange;
  const prevStorageKeyRef = useRef<string | null>(storageKey);

  if (trackedKey !== storageKey) {
    setTrackedKey(storageKey);
    setCustomPlaybooks(storageKey !== null ? readCustomMeetingPlaybooks(orgSlug, userId) : []);
  }

  useEffect(() => {
    if (prevStorageKeyRef.current === storageKey) return;
    prevStorageKeyRef.current = storageKey;
    onScopeChangeRef.current?.();
  }, [storageKey]);

  useEffect(
    () =>
      subscribeMeetingPlaybooksSignOut(
        () => {
          setCustomPlaybooks([]);
          onSignedOutRef.current?.();
        },
        {
          loadSubscriber: () =>
            import('../lib/ceremony-boot.ts').then((mod) => mod.subscribeCeremonySignedOut),
        },
      ),
    [],
  );

  const builtInPlaybooks = useMemo(() => getBuiltInPlaybooks(locale), [locale]);
  const allPlaybooks = useMemo(
    () => [...builtInPlaybooks, ...customPlaybooks],
    [builtInPlaybooks, customPlaybooks],
  );

  const savePlaybook = (input: {
    id?: string | undefined;
    title: string;
    description: string;
    baseTemplate: BuiltInSummaryTemplate;
    cues: readonly string[];
    headings: readonly string[];
    suggestedLinks: readonly PlaybookLinkPath[];
  }) => {
    const res = saveCustomMeetingPlaybook({
      orgSlug,
      userId,
      ...input,
    });
    setCustomPlaybooks(res.playbooks);
    return res;
  };

  const deletePlaybook = (playbookId: string) => {
    const res = deleteCustomMeetingPlaybook(orgSlug, userId, playbookId);
    setCustomPlaybooks(res.playbooks);
    return res;
  };

  return {
    builtInPlaybooks,
    customPlaybooks,
    allPlaybooks,
    canPersist: storageKey !== null,
    savePlaybook,
    deletePlaybook,
  };
}

function useCopyOutlineFeedback(resetScopeKey: string) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    seqRef.current += 1;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopyState('idle');
  }, [resetScopeKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const copyText = (text: string) => {
    if (text.trim() === '') return;
    const seq = ++seqRef.current;
    void (async () => {
      const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
      const ok = await copyPlainText(text, clipboard);
      if (!mountedRef.current || seqRef.current !== seq) return;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (ok) {
        setCopyState('copied');
        timerRef.current = setTimeout(() => {
          if (!mountedRef.current || seqRef.current !== seq) return;
          setCopyState('idle');
          timerRef.current = null;
        }, COPY_RESET_MS);
      } else {
        setCopyState('failed');
      }
    })();
  };

  return { copyState, copyText };
}

interface CustomPlaybooksDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly locale: PlaybookLocale;
  readonly customPlaybooks: readonly MeetingPlaybook[];
  readonly canPersist: boolean;
  readonly onSave: (input: {
    id?: string | undefined;
    title: string;
    description: string;
    baseTemplate: BuiltInSummaryTemplate;
    cues: readonly string[];
    headings: readonly string[];
    suggestedLinks: readonly PlaybookLinkPath[];
  }) => ReturnType<typeof saveCustomMeetingPlaybook>;
  readonly onDelete: (playbookId: string) => ReturnType<typeof deleteCustomMeetingPlaybook>;
  readonly onSelectPlaybook?: ((playbook: MeetingPlaybook) => void) | undefined;
}

function CustomPlaybooksDialog({
  open,
  onOpenChange,
  locale,
  customPlaybooks,
  canPersist,
  onSave,
  onDelete,
  onSelectPlaybook,
}: CustomPlaybooksDialogProps) {
  const copy = getMeetingPlaybooksCopy(locale);
  const instanceId = useId();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [baseTemplate, setBaseTemplate] = useState<BuiltInSummaryTemplate>('customer');
  const [cuesText, setCuesText] = useState('');
  const [headingsText, setHeadingsText] = useState('');
  const [selectedLinks, setSelectedLinks] = useState<readonly PlaybookLinkPath[]>([]);
  const [feedback, setFeedback] = useState<{ kind: 'error' | 'status'; text: string } | null>(null);

  const resetForm = () => {
    setEditingId(null);
    setTitle('');
    setDescription('');
    setBaseTemplate('customer');
    setCuesText('');
    setHeadingsText('');
    setSelectedLinks([]);
  };

  useEffect(() => {
    if (!open) {
      resetForm();
      setFeedback(null);
    }
  }, [open]);

  const atLimit = customPlaybooks.length >= CUSTOM_PLAYBOOKS_MAX && editingId === null;
  const baseSections = SUMMARY_TEMPLATE_SECTIONS[baseTemplate];

  const handleToggleLink = (path: PlaybookLinkPath) => {
    setSelectedLinks((prev) => {
      if (prev.includes(path)) return prev.filter((item) => item !== path);
      if (prev.length >= PLAYBOOK_LINKS_MAX) return prev;
      return [...prev, path];
    });
  };

  const handleEdit = (pb: MeetingPlaybook) => {
    setEditingId(pb.id);
    setTitle(pb.title);
    setDescription(pb.description);
    setBaseTemplate(pb.baseTemplate);
    setCuesText(pb.cues.join('\n'));
    setHeadingsText(pb.headings.join('\n'));
    setSelectedLinks(pb.suggestedLinks);
    setFeedback(null);
  };

  const handleDelete = (pb: MeetingPlaybook) => {
    const res = onDelete(pb.id);
    if (!res.ok) {
      setFeedback({ kind: 'error', text: copy.saveErrors[res.reason] });
      return;
    }
    if (editingId === pb.id) resetForm();
    setFeedback({ kind: 'status', text: copy.deletedSuccess(pb.title) });
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const res = onSave({
      id: editingId ?? undefined,
      title,
      description,
      baseTemplate,
      cues: parsePlaybookLines(cuesText, PLAYBOOK_CUES_MAX, PLAYBOOK_CUE_TEXT_MAX),
      headings: parsePlaybookLines(headingsText, PLAYBOOK_HEADINGS_MAX, PLAYBOOK_HEADING_TEXT_MAX),
      suggestedLinks: selectedLinks,
    });
    if (!res.ok) {
      setFeedback({ kind: 'error', text: copy.saveErrors[res.reason] });
      return;
    }
    const wasEdit = editingId !== null;
    resetForm();
    setFeedback({
      kind: 'status',
      text: wasEdit ? copy.updatedSuccess(res.playbook.title) : copy.savedSuccess(res.playbook.title),
    });
    onSelectPlaybook?.(res.playbook);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-2xl max-h-[90dvh] overflow-y-auto"
        closeLabel={copy.studioClose}
        data-testid="playbook-studio-dialog"
      >
        <DialogHeader>
          <DialogTitle>{copy.studioTitle}</DialogTitle>
          <DialogDescription>{copy.studioDesc}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span data-testid="playbook-studio-counter">
              {copy.studioCounter(customPlaybooks.length, CUSTOM_PLAYBOOKS_MAX)}
            </span>
            {!canPersist && (
              <span className="text-destructive" data-testid="playbook-studio-signin-hint">
                {copy.studioSignInRequired}
              </span>
            )}
          </div>

          {customPlaybooks.length === 0 ? (
            <p className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground" data-testid="playbook-studio-empty">
              {copy.studioEmptyList}
            </p>
          ) : (
            <ul className="space-y-2" data-testid="playbook-studio-list">
              {customPlaybooks.map((pb) => (
                <li
                  key={pb.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3"
                  data-testid={`playbook-studio-item-${pb.id}`}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium">{pb.title}</span>
                      <Badge variant="outline" className="text-xs">
                        {copy.templateNames[pb.baseTemplate]}
                      </Badge>
                    </div>
                    {pb.description !== '' && (
                      <p className="text-xs text-muted-foreground">{pb.description}</p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {onSelectPlaybook && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        onClick={() => {
                          onSelectPlaybook(pb);
                          onOpenChange(false);
                        }}
                        data-testid={`playbook-studio-use-${pb.id}`}
                      >
                        {copy.usePlaybook}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      aria-label={copy.editPlaybookAria(pb.title)}
                      onClick={() => handleEdit(pb)}
                      data-testid={`playbook-studio-edit-${pb.id}`}
                    >
                      {copy.editPlaybook}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={`text-destructive hover:bg-destructive/10 ${PHONE_TARGET}`}
                      aria-label={copy.deletePlaybookAria(pb.title)}
                      onClick={() => handleDelete(pb)}
                      data-testid={`playbook-studio-delete-${pb.id}`}
                    >
                      {copy.deletePlaybook}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {feedback && (
            <p
              role={feedback.kind === 'error' ? 'alert' : 'status'}
              aria-live="polite"
              className={feedback.kind === 'error' ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}
              data-testid="playbook-studio-feedback"
            >
              {feedback.text}
            </p>
          )}

          <form onSubmit={handleSubmit} className="space-y-3 border-t border-border pt-3" data-testid="playbook-studio-form">
            <h3 className="text-sm font-medium">
              {editingId !== null ? copy.studioEditHeading : copy.studioCreateHeading}
            </h3>

            {atLimit && (
              <p className="text-xs text-destructive" data-testid="playbook-studio-limit-hint">
                {copy.studioLimitHint(CUSTOM_PLAYBOOKS_MAX)}
              </p>
            )}

            <div className="space-y-1">
              <Label htmlFor={`pb-title-${instanceId}`}>{copy.fieldTitle}</Label>
              <Input
                id={`pb-title-${instanceId}`}
                type="text"
                value={title}
                maxLength={PLAYBOOK_TITLE_MAX}
                placeholder={copy.fieldTitlePlaceholder}
                disabled={!canPersist || atLimit}
                onChange={(e) => setTitle(e.target.value)}
                data-testid="playbook-form-title"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={`pb-desc-${instanceId}`}>{copy.fieldDescription}</Label>
              <Input
                id={`pb-desc-${instanceId}`}
                type="text"
                value={description}
                maxLength={PLAYBOOK_DESCRIPTION_MAX}
                placeholder={copy.fieldDescriptionPlaceholder}
                disabled={!canPersist || atLimit}
                onChange={(e) => setDescription(e.target.value)}
                data-testid="playbook-form-description"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={`pb-template-${instanceId}`}>{copy.fieldBaseTemplate}</Label>
              <NativeSelect
                id={`pb-template-${instanceId}`}
                className="w-full min-w-0 max-md:min-h-11"
                value={baseTemplate}
                disabled={!canPersist || atLimit}
                onChange={(e) => setBaseTemplate(e.target.value as BuiltInSummaryTemplate)}
                data-testid="playbook-form-template"
              >
                {MEETING_SUMMARY_TEMPLATES.map((code) => (
                  <NativeSelectOption key={code} value={code}>
                    {copy.templateNames[code]}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <p className="text-xs text-muted-foreground">
                {copy.baseSectionsCount(baseSections.length)}
                {baseSections.length > 0 ? `: ${baseSections.map((s) => s.title).join(', ')}` : ''}
              </p>
            </div>

            <div className="space-y-1">
              <Label htmlFor={`pb-cues-${instanceId}`}>{copy.fieldCues}</Label>
              <Textarea
                id={`pb-cues-${instanceId}`}
                rows={4}
                value={cuesText}
                placeholder={copy.fieldCuesPlaceholder}
                disabled={!canPersist || atLimit}
                onChange={(e) => setCuesText(e.target.value)}
                data-testid="playbook-form-cues"
              />
              <p className="text-xs text-muted-foreground">{copy.fieldCuesHint}</p>
            </div>

            <div className="space-y-1">
              <Label htmlFor={`pb-headings-${instanceId}`}>{copy.fieldHeadings}</Label>
              <Textarea
                id={`pb-headings-${instanceId}`}
                rows={3}
                value={headingsText}
                placeholder={copy.fieldHeadingsPlaceholder}
                disabled={!canPersist || atLimit}
                onChange={(e) => setHeadingsText(e.target.value)}
                data-testid="playbook-form-headings"
              />
              <p className="text-xs text-muted-foreground">{copy.fieldHeadingsHint}</p>
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground">{copy.fieldLinks}</span>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label={copy.fieldLinks}>
                {PLAYBOOK_ALLOWED_LINK_PATHS.map((path) => {
                  const pressed = selectedLinks.includes(path);
                  const blockedByCap = !pressed && selectedLinks.length >= PLAYBOOK_LINKS_MAX;
                  return (
                    <Button
                      key={path}
                      type="button"
                      size="sm"
                      variant={pressed ? 'secondary' : 'outline'}
                      aria-pressed={pressed}
                      disabled={!canPersist || atLimit || blockedByCap}
                      className={PHONE_TARGET}
                      onClick={() => handleToggleLink(path)}
                      data-testid={`playbook-form-link-${path.replace(/[^a-z0-9]+/gi, '-')}`}
                    >
                      {getPlaybookLinkLabel(path, locale)}
                    </Button>
                  );
                })}
              </div>
              <p className="text-xs text-muted-foreground">{copy.fieldLinksHint}</p>
            </div>

            <DialogFooter>
              {editingId !== null && (
                <Button
                  type="button"
                  variant="ghost"
                  className={PHONE_TARGET}
                  onClick={() => {
                    resetForm();
                    setFeedback(null);
                  }}
                  data-testid="playbook-form-cancel-edit"
                >
                  {copy.cancelEdit}
                </Button>
              )}
              <Button
                type="submit"
                className={PHONE_TARGET}
                disabled={!canPersist || atLimit}
                data-testid="playbook-form-submit"
              >
                {editingId !== null ? copy.submitUpdate : copy.submitCreate}
              </Button>
            </DialogFooter>
          </form>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface MeetingRecordPlaybookPickerProps {
  readonly orgSlug: string;
  readonly userId: string | null;
  readonly selectedPlaybookId: string;
  readonly onSelectPlaybook: (playbook: MeetingPlaybook | null) => void;
  readonly disabled?: boolean | undefined;
}

/** Playbook selector + Custom Templates Studio trigger rendered beside `<NativeSelect id="record-template">`. */
export function MeetingRecordPlaybookPicker({
  orgSlug,
  userId,
  selectedPlaybookId,
  onSelectPlaybook,
  disabled = false,
}: MeetingRecordPlaybookPickerProps) {
  const locale = resolvePlaybookLocale(useLocale());
  const copy = getMeetingPlaybooksCopy(locale);
  const selectId = useId();
  const [studioOpen, setStudioOpen] = useState(false);
  const onSelectPlaybookRef = useRef(onSelectPlaybook);
  onSelectPlaybookRef.current = onSelectPlaybook;
  const { builtInPlaybooks, customPlaybooks, allPlaybooks, canPersist, savePlaybook, deletePlaybook } =
    useScopedPlaybooks(orgSlug, userId, locale, {
      onSignedOut: () => {
        setStudioOpen(false);
        onSelectPlaybookRef.current(null);
      },
      onScopeChange: () => {
        setStudioOpen(false);
      },
    });

  const selectedPlaybook = useMemo(
    () => allPlaybooks.find((pb) => pb.id === selectedPlaybookId) ?? null,
    [allPlaybooks, selectedPlaybookId],
  );

  useEffect(() => {
    if (selectedPlaybookId !== '' && selectedPlaybook === null) {
      onSelectPlaybookRef.current(null);
    }
  }, [selectedPlaybookId, selectedPlaybook]);

  return (
    <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3" data-testid="record-playbook-picker">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label htmlFor={selectId} className="text-xs font-medium">
          {copy.pickerLabel}
        </Label>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={PHONE_TARGET}
          disabled={disabled}
          onClick={() => setStudioOpen(true)}
          data-testid="record-playbook-studio-trigger"
        >
          {copy.studioTrigger(customPlaybooks.length, CUSTOM_PLAYBOOKS_MAX)}
        </Button>
      </div>
      <NativeSelect
        id={selectId}
        className="w-full min-w-0 max-md:min-h-11"
        value={selectedPlaybook ? selectedPlaybook.id : ''}
        disabled={disabled}
        onChange={(e) => {
          const id = e.target.value;
          const found = allPlaybooks.find((pb) => pb.id === id) ?? null;
          onSelectPlaybook(found);
        }}
        data-testid="record-playbook-select"
      >
        <NativeSelectOption value="">{copy.pickerNone}</NativeSelectOption>
        {builtInPlaybooks.map((pb) => (
          <NativeSelectOption key={pb.id} value={pb.id}>
            {`${copy.builtInBadge}: ${pb.title}`}
          </NativeSelectOption>
        ))}
        {customPlaybooks.map((pb) => (
          <NativeSelectOption key={pb.id} value={pb.id}>
            {`${copy.customBadge}: ${pb.title}`}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {selectedPlaybook ? (
        <div className="space-y-1 text-xs text-muted-foreground" data-testid="record-playbook-preview">
          {selectedPlaybook.description !== '' && <p>{selectedPlaybook.description}</p>}
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="secondary" className="text-xs">
              {copy.templateNames[selectedPlaybook.baseTemplate]}
            </Badge>
            <Badge variant="outline" className="text-xs tabular-nums">
              {`${selectedPlaybook.cues.length} ${copy.cuesHeading.toLowerCase()}`}
            </Badge>
          </div>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{copy.pickerHint}</p>
      )}

      <CustomPlaybooksDialog
        open={studioOpen}
        onOpenChange={setStudioOpen}
        locale={locale}
        customPlaybooks={customPlaybooks}
        canPersist={canPersist}
        onSave={savePlaybook}
        onDelete={(id) => {
          const res = deletePlaybook(id);
          if (res.ok && selectedPlaybookId === id) onSelectPlaybook(null);
          return res;
        }}
        onSelectPlaybook={(pb) => onSelectPlaybook(pb)}
      />
    </div>
  );
}

export interface MeetingRecordPlaybookChecklistProps {
  readonly orgSlug: string;
  readonly userId: string | null;
  readonly meetingTitle: string;
  readonly selectedPlaybookId: string;
  readonly onSelectPlaybookId: (nextId: string) => void;
  readonly tickedCues: ReadonlySet<number>;
  readonly onToggleCue: (index: number) => void;
}

/** Live tickable playbook checklist rendered alongside `<LiveScratchpad />` during active recording (zero RPCs). */
export function MeetingRecordPlaybookChecklist({
  orgSlug,
  userId,
  meetingTitle,
  selectedPlaybookId,
  onSelectPlaybookId,
  tickedCues,
  onToggleCue,
}: MeetingRecordPlaybookChecklistProps) {
  const locale = resolvePlaybookLocale(useLocale());
  const copy = getMeetingPlaybooksCopy(locale);
  const selectId = useId();
  const cueIdPrefix = useId();
  const onSelectPlaybookIdRef = useRef(onSelectPlaybookId);
  onSelectPlaybookIdRef.current = onSelectPlaybookId;
  const { builtInPlaybooks, customPlaybooks, allPlaybooks } = useScopedPlaybooks(orgSlug, userId, locale, {
    onSignedOut: () => {
      onSelectPlaybookIdRef.current('');
    },
  });

  const activePlaybook = useMemo(
    () => allPlaybooks.find((pb) => pb.id === selectedPlaybookId) ?? null,
    [allPlaybooks, selectedPlaybookId],
  );

  const { copyState, copyText } = useCopyOutlineFeedback(`${orgSlug}:${activePlaybook?.id ?? ''}`);

  const doneCount = useMemo(() => {
    if (!activePlaybook) return 0;
    let count = 0;
    for (let i = 0; i < activePlaybook.cues.length; i += 1) {
      if (tickedCues.has(i)) count += 1;
    }
    return count;
  }, [activePlaybook, tickedCues]);

  const outlineText = useMemo(
    () =>
      activePlaybook
        ? formatPlaybookOutline({
            playbook: activePlaybook,
            meetingTitle,
            tickedCueIndexes: tickedCues,
            locale,
          })
        : '',
    [activePlaybook, meetingTitle, tickedCues, locale],
  );

  const copyAnnouncement =
    copyState === 'copied'
      ? copy.copiedOutline
      : copyState === 'failed'
        ? copy.copyOutlineFailed
        : '';

  return (
    <Card data-testid="record-playbook-checklist">
      <CardHeader className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle role="heading" aria-level={2} className="text-base font-medium">
            {copy.liveCardTitle}
          </CardTitle>
          {activePlaybook && (
            <Badge variant="secondary" className="tabular-nums text-xs" data-testid="playbook-checklist-progress">
              {copy.liveProgress(doneCount, activePlaybook.cues.length)}
            </Badge>
          )}
        </div>
        <CardDescription className="text-xs text-muted-foreground">{copy.liveCardDesc}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="space-y-1">
          <Label htmlFor={selectId} className="text-xs">
            {copy.pickerLabel}
          </Label>
          <NativeSelect
            id={selectId}
            className="w-full min-w-0 max-md:min-h-11"
            value={activePlaybook ? activePlaybook.id : ''}
            onChange={(e) => onSelectPlaybookId(e.target.value)}
            data-testid="record-live-playbook-select"
          >
            <NativeSelectOption value="">{copy.pickerNone}</NativeSelectOption>
            {builtInPlaybooks.map((pb) => (
              <NativeSelectOption key={pb.id} value={pb.id}>
                {`${copy.builtInBadge}: ${pb.title}`}
              </NativeSelectOption>
            ))}
            {customPlaybooks.map((pb) => (
              <NativeSelectOption key={pb.id} value={pb.id}>
                {`${copy.customBadge}: ${pb.title}`}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        {!activePlaybook ? (
          <p className="text-xs text-muted-foreground" data-testid="record-playbook-empty">
            {copy.liveEmptyHint}
          </p>
        ) : (
          <>
            <ul className="space-y-1.5" data-testid="record-playbook-cues">
              {activePlaybook.cues.map((cue, idx) => {
                const checkboxId = `${cueIdPrefix}-cue-${idx}`;
                const checked = tickedCues.has(idx);
                return (
                  <li key={checkboxId} className="flex min-h-11 items-center gap-2.5 rounded-md border border-border/60 px-2.5 py-1.5">
                    <Checkbox
                      id={checkboxId}
                      checked={checked}
                      onCheckedChange={() => onToggleCue(idx)}
                      data-testid={`record-playbook-cue-${idx}`}
                    />
                    <Label
                      htmlFor={checkboxId}
                      className={`flex-1 cursor-pointer text-xs leading-snug ${checked ? 'line-through text-muted-foreground' : 'text-foreground'}`}
                    >
                      {cue}
                    </Label>
                  </li>
                );
              })}
            </ul>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                disabled={outlineText === ''}
                onClick={() => copyText(outlineText)}
                data-testid="record-playbook-copy-outline"
              >
                {copyState === 'copied' ? copy.copiedOutline : copy.copyOutline}
              </Button>
              <span
                role="status"
                aria-live="polite"
                className={copyState === 'failed' ? 'text-xs text-destructive' : 'sr-only'}
                data-testid="record-playbook-copy-status"
              >
                {copyAnnouncement}
              </span>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

export interface MeetingPlaybookStudioProps {
  readonly slug: string;
  readonly userId: string | null;
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly summaryTemplate: MeetingSummaryTemplate;
  readonly isRecorder: boolean;
  readonly orgRole: string | null | undefined;
  readonly publishedSummary?: string | null | undefined;
  readonly draftSummary?: string | null | undefined;
  readonly installedModules?: readonly string[] | undefined;
}

/**
 * Compact Playbook & Custom Note Templates Studio card on Meeting Detail (Summary tab)
 * for non-viewer users (`orgRole !== 'viewer'`).
 */
export function MeetingPlaybookStudio({
  slug,
  userId,
  meetingId,
  meetingTitle,
  summaryTemplate,
  isRecorder,
  orgRole,
  publishedSummary,
  draftSummary,
  installedModules,
}: MeetingPlaybookStudioProps) {
  const locale = resolvePlaybookLocale(useLocale());
  const copy = getMeetingPlaybooksCopy(locale);
  const selectId = useId();
  const cueIdPrefix = useId();
  const scopeKey = `${slug}:${meetingId}`;
  const mountedRef = useRef(true);
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const scopeEpochRef = useRef(0);
  const applyInFlightRef = useRef(false);

  // `null` = follow `matchDefaultPlaybookForTemplate(summaryTemplate)`; `''` = explicit "No playbook".
  const [selectedPlaybookId, setSelectedPlaybookId] = useState<string | null>(null);
  const [tickedCues, setTickedCues] = useState<ReadonlySet<number>>(() => new Set());
  const [studioOpen, setStudioOpen] = useState(false);

  const { builtInPlaybooks, customPlaybooks, allPlaybooks, canPersist, savePlaybook, deletePlaybook } =
    useScopedPlaybooks(slug, userId, locale, {
      onSignedOut: () => {
        setStudioOpen(false);
        setSelectedPlaybookId(null);
        setTickedCues(new Set());
      },
      onScopeChange: () => {
        setStudioOpen(false);
      },
    });

  const defaultPlaybook = useMemo(
    () => matchDefaultPlaybookForTemplate(summaryTemplate, allPlaybooks),
    [summaryTemplate, allPlaybooks],
  );
  const activePlaybook = useMemo(() => {
    if (selectedPlaybookId === '') return null;
    if (selectedPlaybookId !== null) {
      return allPlaybooks.find((pb) => pb.id === selectedPlaybookId) ?? null;
    }
    return defaultPlaybook;
  }, [allPlaybooks, selectedPlaybookId, defaultPlaybook]);

  const { copyState, copyText } = useCopyOutlineFeedback(`${scopeKey}:${activePlaybook?.id ?? ''}`);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      applyInFlightRef.current = false;
    };
  }, []);

  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    scopeEpochRef.current += 1;
    applyInFlightRef.current = false;
    setSelectedPlaybookId(null);
    setTickedCues(new Set());
    setStudioOpen(false);
  }, [scopeKey]);

  const applyTemplateMutation = useMutation({
    mutationFn: (vars: {
      targetMeetingId: string;
      template: BuiltInSummaryTemplate;
      scopeKey: string;
      epoch: number;
      cacheEpoch: number;
    }) => orpc.meetings.setTemplate.call({ meetingId: vars.targetMeetingId, summaryTemplate: vars.template }),
    onSettled: (_data, _err, vars) => {
      if (activeScopeRef.current === vars.scopeKey && scopeEpochRef.current === vars.epoch) {
        applyInFlightRef.current = false;
      }
    },
    onSuccess: (_data, vars) => {
      if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.get.key({ input: { meetingId: vars.targetMeetingId } }) });
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.templateSuggest.suggest.key({ input: { meetingId: vars.targetMeetingId } }),
        });
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.templateSuggest.status.key({ input: { meetingId: vars.targetMeetingId } }),
        });
      }
      if (!mountedRef.current || activeScopeRef.current !== vars.scopeKey || scopeEpochRef.current !== vars.epoch) {
        return;
      }
      toast(copy.applyTemplateToast(copy.templateNames[vars.template]), 'success');
    },
  });

  // Fail-closed viewer gate.
  if (!orgRole || orgRole === 'viewer') {
    return null;
  }

  const visibleLinks = activePlaybook
    ? filterPlaybookLinksByModules(activePlaybook.suggestedLinks, installedModules)
    : [];
  const doneCount = activePlaybook
    ? activePlaybook.cues.reduce((acc, _cue, idx) => (tickedCues.has(idx) ? acc + 1 : acc), 0)
    : 0;
  const templateAlreadyApplied = activePlaybook !== null && summaryTemplate === activePlaybook.baseTemplate;
  const applyPending =
    applyTemplateMutation.isPending &&
    applyTemplateMutation.variables?.scopeKey === scopeKey &&
    applyTemplateMutation.variables?.epoch === scopeEpochRef.current;
  const applyError =
    applyTemplateMutation.error &&
    applyTemplateMutation.variables?.scopeKey === scopeKey &&
    applyTemplateMutation.variables?.epoch === scopeEpochRef.current
      ? applyTemplateMutation.error
      : null;

  const handleToggleCue = (idx: number) => {
    setTickedCues((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const handleCopyOutline = () => {
    if (!activePlaybook) return;
    const outline = formatPlaybookOutline({
      playbook: activePlaybook,
      meetingTitle,
      tickedCueIndexes: tickedCues,
      locale,
    });
    copyText(outline);
  };

  const handleApplyTemplate = () => {
    if (!activePlaybook || !isRecorder || templateAlreadyApplied || applyPending || applyInFlightRef.current) return;
    applyInFlightRef.current = true;
    applyTemplateMutation.mutate({
      targetMeetingId: meetingId,
      template: activePlaybook.baseTemplate,
      scopeKey,
      epoch: scopeEpochRef.current,
      cacheEpoch: getCacheEpoch(queryClient),
    });
  };

  const handleAskVy = () => {
    if (!activePlaybook) return;
    const prompt = buildPlaybookVyPrompt({
      playbook: activePlaybook,
      meetingTitle,
      publishedSummary,
      draftSummary,
      isRecorder,
      tickedCueIndexes: tickedCues,
      locale,
    });
    dispatchOpenVyDrawer({ prompt });
  };

  const copyAnnouncement =
    copyState === 'copied'
      ? copy.copiedOutline
      : copyState === 'failed'
        ? copy.copyOutlineFailed
        : '';

  return (
    <Card data-testid="meeting-playbook-studio">
      <CardHeader className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <CardTitle role="heading" aria-level={2} className="text-base font-medium">
              {copy.detailCardTitle}
            </CardTitle>
            <CardDescription className="text-xs text-muted-foreground">{copy.detailCardDesc}</CardDescription>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => setStudioOpen(true)}
            data-testid="detail-playbook-studio-trigger"
          >
            {copy.studioTrigger(customPlaybooks.length, CUSTOM_PLAYBOOKS_MAX)}
          </Button>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <Label htmlFor={selectId} className="text-xs">
              {copy.pickerLabel}
            </Label>
            <NativeSelect
              id={selectId}
              className="w-full min-w-0 max-md:min-h-11"
              value={activePlaybook?.id ?? ''}
              onChange={(e) => {
                setSelectedPlaybookId(e.target.value);
                setTickedCues(new Set());
                applyTemplateMutation.reset();
              }}
              data-testid="detail-playbook-select"
            >
              <NativeSelectOption value="">{copy.pickerNone}</NativeSelectOption>
              {builtInPlaybooks.map((pb) => (
                <NativeSelectOption key={pb.id} value={pb.id}>
                  {`${copy.builtInBadge}: ${pb.title}`}
                </NativeSelectOption>
              ))}
              {customPlaybooks.map((pb) => (
                <NativeSelectOption key={pb.id} value={pb.id}>
                  {`${copy.customBadge}: ${pb.title}`}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {activePlaybook && (
            <Badge variant="secondary" className="h-7 text-xs tabular-nums" data-testid="detail-playbook-progress">
              {copy.liveProgress(doneCount, activePlaybook.cues.length)}
            </Badge>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        <MeetingSmeTemplateBar
          slug={slug}
          meetingId={meetingId}
          meetingTitle={meetingTitle}
          summaryTemplate={summaryTemplate}
          isRecorder={isRecorder}
          orgRole={orgRole}
        />

        {!activePlaybook ? (
          <p className="text-xs text-muted-foreground" data-testid="detail-playbook-empty-hint">
            {copy.detailEmptyHint}
          </p>
        ) : (
          <>
            {activePlaybook.description !== '' && (
              <p className="text-xs text-muted-foreground">{activePlaybook.description}</p>
            )}

            <div className="space-y-1.5">
              <div className="text-xs font-medium text-foreground">{copy.cuesHeading}</div>
              <ul className="space-y-1" data-testid="detail-playbook-cues">
                {activePlaybook.cues.map((cue, idx) => {
                  const checkboxId = `${cueIdPrefix}-detail-cue-${idx}`;
                  const checked = tickedCues.has(idx);
                  return (
                    <li key={checkboxId} className="flex min-h-11 items-center gap-2.5 rounded-md border border-border/60 px-2.5 py-1">
                      <Checkbox
                        id={checkboxId}
                        checked={checked}
                        onCheckedChange={() => handleToggleCue(idx)}
                        data-testid={`detail-playbook-cue-${idx}`}
                      />
                      <Label
                        htmlFor={checkboxId}
                        className={`flex-1 cursor-pointer text-xs leading-snug ${checked ? 'line-through text-muted-foreground' : 'text-foreground'}`}
                      >
                        {cue}
                      </Label>
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="space-y-1.5">
              <div className="text-xs font-medium text-foreground">{copy.headingsHeading}</div>
              <div className="flex flex-wrap gap-1.5" data-testid="detail-playbook-headings">
                {activePlaybook.headings.map((heading) => (
                  <Badge key={heading} variant="outline" className="text-xs font-normal">
                    {heading}
                  </Badge>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={handleCopyOutline}
                data-testid="detail-playbook-copy-outline"
              >
                {copyState === 'copied' ? copy.copiedOutline : copy.copyOutline}
              </Button>

              {isRecorder && (
                <Button
                  type="button"
                  size="sm"
                  variant={templateAlreadyApplied ? 'secondary' : 'default'}
                  className={PHONE_TARGET}
                  disabled={templateAlreadyApplied || applyPending}
                  loading={applyPending}
                  onClick={handleApplyTemplate}
                  data-testid="detail-playbook-apply-template"
                >
                  {templateAlreadyApplied
                    ? copy.applyTemplateApplied(copy.templateNames[activePlaybook.baseTemplate])
                    : copy.applyTemplate(copy.templateNames[activePlaybook.baseTemplate])}
                </Button>
              )}

              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                onClick={handleAskVy}
                data-testid="detail-playbook-ask-vy"
              >
                {copy.askVyButton}
              </Button>

              <span
                role="status"
                aria-live="polite"
                className={copyState === 'failed' ? 'text-xs text-destructive' : 'sr-only'}
                data-testid="detail-playbook-copy-status"
              >
                {copyAnnouncement}
              </span>
            </div>

            {applyError && <ErrorText>{errorMessage(applyError)}</ErrorText>}

            {visibleLinks.length > 0 && (
              <div className="space-y-1.5 border-t border-border/60 pt-3" data-testid="detail-playbook-links">
                <div className="text-xs font-medium text-muted-foreground">{copy.linksHeading}</div>
                <div className="flex flex-wrap gap-2">
                  {visibleLinks.map((path) => (
                    <Link
                      key={path}
                      to={path}
                      params={{ slug }}
                      className={`${buttonVariants({ size: 'sm', variant: 'outline' })} ${PHONE_TARGET}`}
                      data-testid={`detail-playbook-link-${path.replace(/[^a-z0-9]+/gi, '-')}`}
                    >
                      {getPlaybookLinkLabel(path, locale)}
                    </Link>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </CardContent>

      <CustomPlaybooksDialog
        open={studioOpen}
        onOpenChange={setStudioOpen}
        locale={locale}
        customPlaybooks={customPlaybooks}
        canPersist={canPersist}
        onSave={savePlaybook}
        onDelete={(id) => {
          const res = deletePlaybook(id);
          if (res.ok && (selectedPlaybookId === id || activePlaybook?.id === id)) {
            setSelectedPlaybookId('');
            setTickedCues(new Set());
            applyTemplateMutation.reset();
          }
          return res;
        }}
        onSelectPlaybook={(pb) => {
          setSelectedPlaybookId(pb.id);
          setTickedCues(new Set());
          applyTemplateMutation.reset();
        }}
      />
    </Card>
  );
}
