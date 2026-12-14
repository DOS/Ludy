// SPDX-License-Identifier: AGPL-3.0-only
// Member-scoped @Vy Stale & Conflicting SOP/Wiki Auditor dialog for Notes
// (Wave 19B Slice 5, #8782, Epic #8774, ADR-0037, ADR-0049):
// displays AI vs deterministic mode badge, scanned shared org document count, executive summary,
// severity-grouped findings (high / medium / low) with clickable note links opening ?note=<id>,
// 1-click "Open document", and explicit human-confirmed "Create review to-do" calling notes.todos.create
// (never auto-mutating any note or creating to-dos without an explicit user click).
import { useMutation } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  NOTE_WIKI_AUDIT_SEVERITIES,
  TODO_DETAILS_MAX,
  TODO_TITLE_MAX,
  type NoteWikiAuditFinding,
  type NoteWikiAuditFindingKind,
  type NoteWikiAuditResult,
  type NoteWikiAuditSeverity,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { clientForOrg, errorMessage } from '../../lib/api.ts';
import { ErrorText } from '../ui.tsx';

export interface NoteWikiAuditRequestToken {
  readonly slug: string;
  readonly seq: number;
}

export function isCurrentWikiAuditRequest(
  request: NoteWikiAuditRequestToken,
  current: NoteWikiAuditRequestToken,
): boolean {
  return request.slug === current.slug && request.seq === current.seq;
}

export interface NoteWikiAuditSeverityGroup {
  readonly severity: NoteWikiAuditSeverity;
  readonly findings: readonly NoteWikiAuditFinding[];
}

/** Groups findings in fixed High -> Medium -> Low order, omitting empty groups. */
export function groupWikiAuditFindingsBySeverity(
  findings: readonly NoteWikiAuditFinding[],
): NoteWikiAuditSeverityGroup[] {
  const buckets: Record<NoteWikiAuditSeverity, NoteWikiAuditFinding[]> = {
    high: [],
    medium: [],
    low: [],
  };
  for (const finding of findings) {
    buckets[finding.severity].push(finding);
  }
  const groups: NoteWikiAuditSeverityGroup[] = [];
  for (const severity of NOTE_WIKI_AUDIT_SEVERITIES) {
    if (buckets[severity].length > 0) {
      groups.push({ severity, findings: buckets[severity] });
    }
  }
  return groups;
}

/** Builds the human-confirmed review to-do payload from a finding, strictly bounded to contract limits. */
export function buildWikiAuditTodoPayload(
  finding: NoteWikiAuditFinding,
  language: 'vi' | 'en' = 'vi',
): { title: string; details: string; priority: 2 | 3; sourceNoteId?: string | undefined } {
  const fallbackTitle =
    language === 'en'
      ? `Review Wiki/SOP: ${finding.noteTitles[0] ?? finding.title}`
      : `Rà soát Wiki/SOP: ${finding.noteTitles[0] ?? finding.title}`;
  const rawTitle = (finding.suggestedTodoTitle ?? fallbackTitle).replace(/\s+/g, ' ').trim();
  const title = (rawTitle.length > 0 ? rawTitle : fallbackTitle).slice(0, TODO_TITLE_MAX).trim();
  const noteList = finding.noteTitles.filter((t) => t.trim().length > 0).join(', ');
  const detailsLines = [
    finding.detail.trim(),
    noteList.length > 0
      ? language === 'en'
        ? `Related documents: ${noteList}`
        : `Tài liệu liên quan: ${noteList}`
      : '',
  ].filter(Boolean);
  const details = detailsLines.join('\n').slice(0, TODO_DETAILS_MAX);
  const primaryNoteId = finding.noteIds[0];
  return {
    title,
    details,
    priority: finding.severity === 'high' ? 2 : 3,
    ...(primaryNoteId ? { sourceNoteId: primaryNoteId } : {}),
  };
}

function severityBadgeVariant(severity: NoteWikiAuditSeverity): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'high') return 'destructive';
  if (severity === 'medium') return 'warning';
  return 'secondary';
}

type WikiAuditKindKey =
  | 'kind.overdueReview'
  | 'kind.unverifiedSop'
  | 'kind.potentialConflict'
  | 'kind.brokenWikilink'
  | 'kind.missingStructure';

function kindLabelKey(kind: NoteWikiAuditFindingKind): WikiAuditKindKey {
  switch (kind) {
    case 'overdue_review':
      return 'kind.overdueReview';
    case 'unverified_sop':
      return 'kind.unverifiedSop';
    case 'potential_conflict':
      return 'kind.potentialConflict';
    case 'broken_wikilink':
      return 'kind.brokenWikilink';
    case 'missing_structure':
      return 'kind.missingStructure';
  }
}

export interface NoteWikiAuditDialogProps {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Navigates to the selected shared org note (?list=shared&note=<id>). */
  onOpenNote: (noteId: string) => void;
  /** Whether the caller can create personal review to-dos (writers vs read-only viewers). */
  canCreateTodo?: boolean | undefined;
  /** Optional initial result for deterministic SSR/unit tests. */
  initialResult?: NoteWikiAuditResult | null | undefined;
}

export function NoteWikiAuditDialog({
  slug,
  open,
  onOpenChange,
  onOpenNote,
  canCreateTodo = true,
  initialResult = null,
}: NoteWikiAuditDialogProps) {
  const t = useTranslations('notes.wikiAudit');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';

  const [prevSlug, setPrevSlug] = useState(slug);
  const [result, setResult] = useState<NoteWikiAuditResult | null>(initialResult);
  const [createdTodoByFinding, setCreatedTodoByFinding] = useState<Record<string, string>>({});
  const [todoErrorByFinding, setTodoErrorByFinding] = useState<Record<string, string>>({});

  if (slug !== prevSlug) {
    setPrevSlug(slug);
    setResult(null);
    setCreatedTodoByFinding({});
    setTodoErrorByFinding({});
  }

  const activeRef = useRef<NoteWikiAuditRequestToken>({ slug, seq: 0 });
  const prevContextRef = useRef<{ slug: string; open: boolean } | null>(null);

  const auditMutation = useMutation({
    mutationFn: async (vars: NoteWikiAuditRequestToken): Promise<NoteWikiAuditResult | null> => {
      if (!isCurrentWikiAuditRequest(vars, activeRef.current)) return null;
      return clientForOrg(vars.slug).notes.auditWiki({ language });
    },
    onSuccess: (data, vars) => {
      if (!data || !isCurrentWikiAuditRequest(vars, activeRef.current)) return;
      setResult(data);
    },
    onError: (_err, vars) => {
      if (!isCurrentWikiAuditRequest(vars, activeRef.current)) return;
      setResult(null);
    },
  });

  const createTodoMutation = useMutation({
    mutationFn: async (vars: { token: NoteWikiAuditRequestToken; finding: NoteWikiAuditFinding }) => {
      const payload = buildWikiAuditTodoPayload(vars.finding, language);
      return clientForOrg(vars.token.slug).notes.todos.create(payload);
    },
    onSuccess: (created, vars) => {
      if (!isCurrentWikiAuditRequest(vars.token, activeRef.current)) return;
      setCreatedTodoByFinding((prev) => ({ ...prev, [vars.finding.id]: created.todoId }));
      setTodoErrorByFinding((prev) => {
        if (!(vars.finding.id in prev)) return prev;
        const next = { ...prev };
        delete next[vars.finding.id];
        return next;
      });
    },
    onError: (err, vars) => {
      if (!isCurrentWikiAuditRequest(vars.token, activeRef.current)) return;
      setTodoErrorByFinding((prev) => ({ ...prev, [vars.finding.id]: errorMessage(err) }));
    },
  });

  const triggerAudit = auditMutation.mutate;
  const resetAudit = auditMutation.reset;
  const resetTodo = createTodoMutation.reset;

  useEffect(() => {
    const prev = prevContextRef.current;
    prevContextRef.current = { slug, open };

    if (prev === null) {
      if (open && initialResult === null) {
        const nextToken: NoteWikiAuditRequestToken = { slug, seq: activeRef.current.seq + 1 };
        activeRef.current = nextToken;
        triggerAudit(nextToken);
      }
      return;
    }

    const slugChanged = prev.slug !== slug;
    const reopened = open && !prev.open;
    const closed = !open && prev.open;

    if (slugChanged || closed) {
      activeRef.current = { slug, seq: activeRef.current.seq + 1 };
      resetAudit();
      resetTodo();
    }

    if (closed) {
      setResult(null);
      setCreatedTodoByFinding({});
      setTodoErrorByFinding({});
    }

    if (open && (reopened || slugChanged)) {
      const nextToken: NoteWikiAuditRequestToken = { slug, seq: activeRef.current.seq + 1 };
      activeRef.current = nextToken;
      if (reopened) {
        setResult(null);
        setCreatedTodoByFinding({});
        setTodoErrorByFinding({});
      }
      resetAudit();
      resetTodo();
      triggerAudit(nextToken);
    }
  }, [slug, open, initialResult, triggerAudit, resetAudit, resetTodo]);

  const groups = useMemo(
    () => (result ? groupWikiAuditFindingsBySeverity(result.findings) : []),
    [result],
  );

  const handleRerun = () => {
    if (auditMutation.isPending || createTodoMutation.isPending) return;
    const nextToken: NoteWikiAuditRequestToken = { slug, seq: activeRef.current.seq + 1 };
    activeRef.current = nextToken;
    setCreatedTodoByFinding({});
    setTodoErrorByFinding({});
    resetTodo();
    triggerAudit(nextToken);
  };

  const handleOpenNote = (noteId: string) => {
    onOpenNote(noteId);
    onOpenChange(false);
  };

  const handleCreateTodo = (finding: NoteWikiAuditFinding) => {
    if (!canCreateTodo || createTodoMutation.isPending || createdTodoByFinding[finding.id]) return;
    createTodoMutation.mutate({
      token: { ...activeRef.current },
      finding,
    });
  };

  const modeHintKey =
    result?.ai === 'budget'
      ? 'modeHintBudget'
      : result?.ai === 'unavailable'
        ? 'modeHintUnavailable'
        : result?.ai === 'off' && result.scannedCount > 0
          ? 'modeHintOff'
          : null;

  const creatingFindingId = createTodoMutation.isPending
    ? createTodoMutation.variables?.finding.id ?? null
    : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tCommon('close')}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
        data-testid="note-wiki-audit-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ProjectIcon name="sparkles" className="size-4 text-primary" />
            <span>{t('title')}</span>
          </DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4">
          {auditMutation.error && (
            <div data-testid="note-wiki-audit-error">
              <ErrorText>{errorMessage(auditMutation.error)}</ErrorText>
            </div>
          )}

          {auditMutation.isPending && (
            <div
              role="status"
              aria-busy="true"
              aria-label={t('loading')}
              data-testid="note-wiki-audit-loading"
              className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-4"
            >
              <p className="text-xs text-subtle-foreground">{t('loading')}</p>
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-5/6" />
              <Skeleton className="h-16 w-full" />
            </div>
          )}

          {!auditMutation.isPending && result && (
            <div className="min-w-0 space-y-4" data-testid="note-wiki-audit-result">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="proposal" data-testid="note-wiki-audit-vy-badge">
                  {t('vyBadge')}
                </Badge>
                <Badge
                  variant={result.ai === 'used' ? 'secondary' : 'outline'}
                  data-testid="note-wiki-audit-mode-badge"
                >
                  {result.ai === 'used' ? t('modeAi') : t('modeDeterministic')}
                </Badge>
                <Badge variant="secondary" data-testid="note-wiki-audit-scanned-count">
                  {t('scannedCount', { count: String(result.scannedCount) })}
                </Badge>
              </div>

              {modeHintKey && (
                <p
                  role="note"
                  data-testid="note-wiki-audit-mode-hint"
                  className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-subtle-foreground"
                >
                  {t(modeHintKey)}
                </p>
              )}

              <div
                data-testid="note-wiki-audit-summary"
                className="rounded-lg border border-border bg-muted/20 p-3 text-sm text-foreground break-words"
              >
                {result.summary}
              </div>

              {groups.length === 0 ? (
                <div
                  data-testid="note-wiki-audit-empty"
                  className="flex items-start gap-2 rounded-lg border border-border bg-muted/20 p-4 text-sm text-subtle-foreground"
                >
                  <ProjectIcon name="check" className="mt-0.5 size-4 text-success" />
                  <p className="min-w-0 flex-1 break-words">{t('emptyHealthy')}</p>
                </div>
              ) : (
                <div className="space-y-4" data-testid="note-wiki-audit-groups">
                  {groups.map((group) => (
                    <section
                      key={group.severity}
                      aria-label={t(`severityGroup.${group.severity}`, {
                        count: String(group.findings.length),
                      })}
                      data-testid={`note-wiki-audit-group-${group.severity}`}
                      className="space-y-2.5"
                    >
                      <div className="flex items-center gap-2">
                        <h3 className="text-xs font-semibold tracking-wide text-subtle-foreground uppercase">
                          {t(`severity.${group.severity}`)}
                        </h3>
                        <Badge variant={severityBadgeVariant(group.severity)}>
                          {group.findings.length}
                        </Badge>
                      </div>

                      <ul className="space-y-2.5">
                        {group.findings.map((finding) => {
                          const createdTodoId = createdTodoByFinding[finding.id];
                          const todoErr = todoErrorByFinding[finding.id];
                          const isCreatingThis = creatingFindingId === finding.id;
                          const primaryNoteId = finding.noteIds[0];

                          return (
                            <li
                              key={finding.id}
                              data-testid={`note-wiki-audit-finding-${finding.id}`}
                              className="min-w-0 space-y-2.5 rounded-lg border border-border bg-card p-3"
                            >
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant={severityBadgeVariant(finding.severity)}>
                                  {t(`severity.${finding.severity}`)}
                                </Badge>
                                <Badge variant="outline">{t(kindLabelKey(finding.kind))}</Badge>
                              </div>

                              <div className="min-w-0 space-y-1">
                                <p className="text-sm font-medium text-foreground break-words">
                                  {finding.title}
                                </p>
                                <p className="text-xs leading-relaxed text-subtle-foreground break-words">
                                  {finding.detail}
                                </p>
                              </div>

                              <div className="flex flex-wrap gap-1.5">
                                {finding.noteIds.map((noteId, index) => {
                                  const noteTitle = finding.noteTitles[index] ?? t('untitledNote');
                                  return (
                                    <button
                                      key={noteId}
                                      type="button"
                                      onClick={() => handleOpenNote(noteId)}
                                      data-testid={`note-wiki-audit-note-link-${finding.id}-${noteId}`}
                                      className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-left text-xs font-medium text-link transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8"
                                    >
                                      <ProjectIcon name="file" className="size-3.5 shrink-0" />
                                      <span className="truncate">{noteTitle}</span>
                                    </button>
                                  );
                                })}
                              </div>

                              <div className="flex flex-wrap items-center gap-2 pt-1">
                                {primaryNoteId && (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={() => handleOpenNote(primaryNoteId)}
                                    data-testid={`note-wiki-audit-open-btn-${finding.id}`}
                                    className="min-h-11 gap-1.5 md:min-h-9"
                                  >
                                    <ProjectIcon name="file" className="size-3.5" />
                                    <span>{t('openDocumentAction')}</span>
                                  </Button>
                                )}

                                {canCreateTodo && (
                                  <Button
                                    type="button"
                                    variant={createdTodoId ? 'secondary' : 'default'}
                                    size="sm"
                                    loading={isCreatingThis}
                                    disabled={Boolean(createdTodoId) || createTodoMutation.isPending}
                                    onClick={() => handleCreateTodo(finding)}
                                    data-testid={`note-wiki-audit-create-todo-btn-${finding.id}`}
                                    className="min-h-11 gap-1.5 md:min-h-9"
                                  >
                                    <ProjectIcon
                                      name={createdTodoId ? 'check' : 'checklist'}
                                      className="size-3.5"
                                    />
                                    <span>
                                      {createdTodoId ? t('todoCreatedAction') : t('createTodoAction')}
                                    </span>
                                  </Button>
                                )}
                              </div>

                              {todoErr && (
                                <div data-testid={`note-wiki-audit-todo-error-${finding.id}`}>
                                  <ErrorText>{todoErr}</ErrorText>
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  ))}
                </div>
              )}

              <p
                data-testid="note-wiki-audit-privacy-notice"
                className="text-xs text-subtle-foreground"
              >
                {t('privacyNotice')}
              </p>
            </div>
          )}
        </div>

        <DialogFooter className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
          <Button
            type="button"
            variant="outline"
            onClick={handleRerun}
            disabled={auditMutation.isPending || createTodoMutation.isPending}
            data-testid="note-wiki-audit-rerun"
            className="min-h-11 sm:min-h-9"
          >
            {t('rerunAction')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => onOpenChange(false)}
            data-testid="note-wiki-audit-close"
            className="min-h-11 sm:min-h-9"
          >
            {tCommon('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
