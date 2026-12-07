// SPDX-License-Identifier: AGPL-3.0-only
// Task-level Git (GitHub, GitLab, Bitbucket) issue/PR/MR chips, commit badges, tainted warnings, and manual link editor (#5158, #7032, ADR-0060).
import {
  GIT_COMMIT_SHA_PATTERN,
  buildProjectGitBranchName,
  parseGitItemUrl,
  type GitProvider,
  type GithubCiState,
  type GithubExternalState,
  type GithubLinkKind,
  type GithubReviewState,
} from '@ludy/kernel-contract';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogClose,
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
import { ErrorText, FieldError, RowsSkeleton, fieldControl } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

const ALLOWED_GIT_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);

export function safeGitItemUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || !ALLOWED_GIT_HOSTS.has(parsed.hostname)) return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function safeGithubItemUrl(rawUrl: string): string | null {
  return safeGitItemUrl(rawUrl);
}

export function gitProviderDisplayName(provider: GitProvider | null | undefined): string {
  switch (provider) {
    case 'gitlab':
      return 'GitLab';
    case 'bitbucket':
      return 'Bitbucket';
    default:
      return 'GitHub';
  }
}

export function formatGitLinkRef(
  link: { readonly provider: GitProvider; readonly kind: GithubLinkKind; readonly externalNumber: number },
): string {
  const sigil = link.provider === 'gitlab' && link.kind === 'pull_request' ? '!' : '#';
  return `${sigil}${link.externalNumber}`;
}

export function formatGitLinkBadge(
  link: { readonly provider: GitProvider; readonly kind: GithubLinkKind; readonly externalNumber: number },
  labels: { readonly issue: string; readonly pr: string; readonly mr: string },
): string {
  const providerLabel = gitProviderDisplayName(link.provider);
  const kindLabel =
    link.kind === 'issue'
      ? labels.issue
      : link.provider === 'gitlab'
        ? labels.mr
        : labels.pr;
  return `${providerLabel} ${kindLabel} ${formatGitLinkRef(link)}`;
}

export function shortCommitSha(sha: string | null | undefined): string | null {
  if (!sha) return null;
  const trimmed = sha.trim().toLowerCase();
  if (!GIT_COMMIT_SHA_PATTERN.test(trimmed)) return null;
  return trimmed.slice(0, 7);
}

export function githubStateBadgeVariant(
  state: GithubExternalState,
): 'success' | 'secondary' | 'brand' | 'outline' {
  switch (state) {
    case 'open':
      return 'success';
    case 'draft':
      return 'secondary';
    case 'merged':
      return 'brand';
    case 'closed':
      return 'outline';
  }
}

export function githubReviewBadgeVariant(
  state: GithubReviewState,
): 'success' | 'destructive' | 'secondary' | 'outline' {
  switch (state) {
    case 'approved':
      return 'success';
    case 'changes_requested':
      return 'destructive';
    case 'commented':
      return 'secondary';
    case 'pending':
      return 'outline';
  }
}

export function githubCiBadgeVariant(
  state: GithubCiState,
): 'success' | 'destructive' | 'warning' | 'secondary' {
  switch (state) {
    case 'success':
      return 'success';
    case 'failure':
      return 'destructive';
    case 'pending':
      return 'warning';
    case 'neutral':
      return 'secondary';
  }
}

export function reviewStateMessageKey(
  state: GithubReviewState,
): 'reviewStateApproved' | 'reviewStateChangesRequested' | 'reviewStateCommented' | 'reviewStatePending' {
  switch (state) {
    case 'approved':
      return 'reviewStateApproved';
    case 'changes_requested':
      return 'reviewStateChangesRequested';
    case 'commented':
      return 'reviewStateCommented';
    case 'pending':
      return 'reviewStatePending';
  }
}

export function ciStateMessageKey(
  state: GithubCiState,
): 'ciStateSuccess' | 'ciStateFailure' | 'ciStatePending' | 'ciStateNeutral' {
  switch (state) {
    case 'success':
      return 'ciStateSuccess';
    case 'failure':
      return 'ciStateFailure';
    case 'pending':
      return 'ciStatePending';
    case 'neutral':
      return 'ciStateNeutral';
  }
}

export function ProjectTaskGithubLinks({
  projectId,
  taskId,
  taskTitle = '',
  issueType = 'task',
  githubEnabled = false,
  canWrite = false,
  onChanged,
}: {
  projectId: string;
  taskId: string;
  taskTitle?: string;
  issueType?: string | null | undefined;
  githubEnabled?: boolean;
  canWrite?: boolean;
  onChanged?: (() => void) | undefined;
}) {
  const t = useTranslations('projects.github');
  const tc = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const urlInputId = useId();
  const repoSelectId = useId();
  const [urlDraft, setUrlDraft] = useState('');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [copiedBranch, setCopiedBranch] = useState(false);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [selectedRepo, setSelectedRepo] = useState('');
  const [includeDescription, setIncludeDescription] = useState(true);
  const [createNotice, setCreateNotice] = useState<string | null>(null);

  const linksQuery = useQuery({
    ...orpc.projects.github.taskLinks.queryOptions({ input: { projectId, taskId } }),
    enabled: githubEnabled,
  });

  const bindingQuery = useQuery({
    ...orpc.projects.github.bindingGet.queryOptions({ input: { projectId } }),
    enabled: githubEnabled && canWrite,
  });

  const aiPrSummary = useMutation({
    mutationFn: () => client.projects.github.aiPrSummary({ projectId, taskId, language: locale }),
  });

  const aiIssueMatch = useMutation({
    mutationFn: () => client.projects.github.aiIssueMatch({ projectId, taskId, language: locale }),
  });

  const { reset: resetPrSummary } = aiPrSummary;
  const { reset: resetIssueMatch } = aiIssueMatch;

  useEffect(() => {
    resetPrSummary();
    resetIssueMatch();
  }, [projectId, taskId, resetPrSummary, resetIssueMatch]);

  const invalidate = () => {
    void queryClient.invalidateQueries({
      queryKey: orpc.projects.github.taskLinks.queryKey({ input: { projectId, taskId } }),
    });
    void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
    onChanged?.();
  };

  const addLink = useMutation(
    orpc.projects.github.taskLinkAdd.mutationOptions({
      onSuccess: () => {
        setUrlDraft('');
        setUrlError(null);
        invalidate();
        if (aiIssueMatch.data) aiIssueMatch.reset();
      },
    }),
  );

  const removeLink = useMutation(
    orpc.projects.github.taskLinkRemove.mutationOptions({
      onSuccess: () => invalidate(),
    }),
  );

  const createIssue = useMutation(
    orpc.projects.github.createIssue.mutationOptions({
      onSuccess: (res) => {
        setCreateDialogOpen(false);
        setCreateNotice(res.alreadyLinked ? t('createIssueAlreadyLinked') : t('createIssueQueuedNotice', { repo: res.repoFullName }));
        invalidate();
      },
    }),
  );

  // Strict opt-in: when GitHub integration is disabled, render nothing and perform zero API queries.
  if (!githubEnabled) return null;

  const links = linksQuery.data?.links ?? [];
  const taskKey = linksQuery.data?.taskKey ?? null;
  const activeBinding = bindingQuery.data?.binding ?? null;
  const boundRepos = activeBinding?.repos ?? [];
  const activeGitProvider: GitProvider = activeBinding?.gitProvider ?? 'github';
  const activeProviderName = gitProviderDisplayName(activeGitProvider);
  const hasIssueLink = links.some((l) => l.kind === 'issue');
  const branchSlug = taskKey
    ? buildProjectGitBranchName({
        issueType,
        taskKey,
        taskId,
        title: taskTitle,
      })
    : null;
  const effectiveRepo =
    boundRepos.find((r) => r.repoFullName === selectedRepo)?.repoFullName ?? boundRepos[0]?.repoFullName ?? '';

  const copyBranch = async () => {
    if (!branchSlug || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(branchSlug);
    } catch {
      return;
    }
    setCopiedBranch(true);
    setTimeout(() => setCopiedBranch(false), 2000);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canWrite || addLink.isPending) return;
    const trimmed = urlDraft.trim();
    if (!parseGitItemUrl(trimmed)) {
      setUrlError(t('linkUrlInvalid'));
      return;
    }
    setUrlError(null);
    addLink.mutate({
      projectId,
      taskId,
      url: trimmed,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <section
      aria-label={t('linksSectionTitle')}
      className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
      data-testid="project-task-github-links"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <ProjectIcon name="link" className="size-4 text-muted-foreground" />
            <span>{t('linksSectionTitle')}</span>
          </h3>
          <p className="text-xs text-muted-foreground">{t('linksSectionHint')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {taskKey && (
            <Badge variant="outline" className="font-mono text-xs" data-testid="task-dialog-github-key">
              {t('taskKeyLabel', { key: taskKey })}
            </Badge>
          )}
          {branchSlug && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void copyBranch()}
              className="min-h-11 gap-1.5 px-3 font-mono text-xs"
              aria-label={`${t('copyBranchBtn')}: ${branchSlug}`}
              data-testid="github-copy-branch-btn"
            >
              <ProjectIcon name={copiedBranch ? 'check' : 'gitBranch'} className="size-3.5 shrink-0" />
              <span className="truncate">{copiedBranch ? t('copyBranchCopied') : branchSlug}</span>
            </Button>
          )}
          {canWrite && !hasIssueLink && boundRepos.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setCreateNotice(null);
                setSelectedRepo(effectiveRepo);
                setCreateDialogOpen(true);
              }}
              className="min-h-11 gap-1.5 px-3 text-xs"
              data-testid="github-create-issue-open-btn"
            >
              <ProjectIcon name="plus" className="size-3.5 shrink-0" />
              <span>
                {activeGitProvider === 'github'
                  ? t('createIssueBtn')
                  : t('createIssueBtnProvider', { provider: activeProviderName })}
              </span>
            </Button>
          )}
        </div>
      </div>

      {copiedBranch && branchSlug && (
        <p className="sr-only" role="status" aria-live="polite">
          {t('copyBranchCopied')}
        </p>
      )}

      {createNotice && (
        <Alert className="border-border bg-background/80" data-testid="github-create-issue-notice">
          <AlertDescription className="text-xs text-foreground">{createNotice}</AlertDescription>
        </Alert>
      )}

      {linksQuery.isPending ? (
        <RowsSkeleton rows={2} />
      ) : linksQuery.error ? (
        <ErrorText>{errorMessage(linksQuery.error)}</ErrorText>
      ) : links.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="github-links-empty">
          {t('linksEmpty')}
        </p>
      ) : (
        <ul className="space-y-2">
          {links.map((link) => {
            const safeHref = safeGitItemUrl(link.externalUrl);
            const stateKey =
              link.externalState === 'open'
                ? 'linkStateOpen'
                : link.externalState === 'draft'
                  ? 'linkStateDraft'
                  : link.externalState === 'merged'
                    ? 'linkStateMerged'
                    : 'linkStateClosed';
            const badgeText = formatGitLinkBadge(link, {
              issue: t('linkTypeIssue'),
              pr: t('linkTypePr'),
              mr: t('linkTypeMr'),
            });
            const commitShort = shortCommitSha(link.latestCommitSha);
            const commitTooltip = link.latestCommitMessage
              ? `${commitShort} ${link.latestCommitMessage}`
              : (commitShort ?? undefined);

            return (
              <li
                key={link.id}
                className="flex flex-col gap-2 rounded-md border border-border bg-background p-2.5 text-xs sm:flex-row sm:items-center sm:justify-between"
                data-testid="github-task-link-item"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      variant="outline"
                      className="h-5 px-1.5 font-mono text-[11px]"
                      data-testid="git-link-provider-badge"
                    >
                      {badgeText}
                    </Badge>
                    <Badge variant={githubStateBadgeVariant(link.externalState)} className="h-5 px-1.5 text-[11px]">
                      {t(stateKey)}
                    </Badge>
                    {link.hydrating && (
                      <Badge variant="secondary" className="h-5 px-1.5 text-[11px]">
                        {t('hydratingBadge')}
                      </Badge>
                    )}
                    <Badge
                      variant="warning"
                      className="h-5 px-1.5 text-[11px]"
                      title={t('taintedHint')}
                      data-testid="github-link-tainted-badge"
                    >
                      {t('taintedBadge')}
                    </Badge>
                    {link.kind === 'pull_request' && link.reviewState && (
                      <Badge
                        variant={githubReviewBadgeVariant(link.reviewState)}
                        className="h-5 px-1.5 text-[11px]"
                        data-testid="github-link-review-badge"
                      >
                        {t(reviewStateMessageKey(link.reviewState))}
                      </Badge>
                    )}
                    {link.kind === 'pull_request' && link.ciState && (
                      (() => {
                        const safeDetailsHref = link.ciDetailsUrl ? safeGitItemUrl(link.ciDetailsUrl) : null;
                        const label = t(ciStateMessageKey(link.ciState));
                        return safeDetailsHref ? (
                          <a
                            href={safeDetailsHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex min-h-11 items-center rounded focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-6"
                            data-testid="github-link-ci-badge"
                          >
                            <Badge variant={githubCiBadgeVariant(link.ciState)} className="h-5 px-1.5 text-[11px]">
                              {label}
                            </Badge>
                          </a>
                        ) : (
                          <Badge
                            variant={githubCiBadgeVariant(link.ciState)}
                            className="h-5 px-1.5 text-[11px]"
                            data-testid="github-link-ci-badge"
                          >
                            {label}
                          </Badge>
                        );
                      })()
                    )}
                  </div>
                  {safeHref ? (
                    <a
                      href={safeHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-11 items-center break-words rounded font-medium text-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-6"
                    >
                      {link.externalTitle}
                    </a>
                  ) : (
                    <p className="break-words font-medium text-foreground">{link.externalTitle}</p>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="truncate font-mono" title={link.repoFullName}>
                      {link.repoFullName}
                    </span>
                    {link.branchName && (
                      <Badge
                        variant="secondary"
                        className="h-5 max-w-48 gap-1 px-1.5 font-mono text-[11px]"
                        title={link.branchName}
                        data-testid="git-link-branch-badge"
                      >
                        <ProjectIcon name="gitBranch" className="size-3 shrink-0" />
                        <span className="truncate">{link.branchName}</span>
                      </Badge>
                    )}
                    {commitShort && (
                      <Badge
                        variant="outline"
                        className="h-5 max-w-64 gap-1 px-1.5 font-mono text-[11px]"
                        title={commitTooltip}
                        data-testid="git-link-commit-badge"
                      >
                        <span className="shrink-0">{commitShort}</span>
                        {link.latestCommitMessage && (
                          <span className="truncate font-sans text-muted-foreground">{link.latestCommitMessage}</span>
                        )}
                      </Badge>
                    )}
                    {link.authorLogin && <span>{`@${link.authorLogin}`}</span>}
                  </div>
                </div>
                {canWrite && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={removeLink.isPending}
                    onClick={() =>
                      removeLink.mutate({
                        projectId,
                        taskId,
                        linkId: link.id,
                        idempotencyKey: crypto.randomUUID(),
                      })
                    }
                    aria-label={`${t('linkRemoveBtn')}: ${formatGitLinkRef(link)}`}
                    className="min-h-11 min-w-11 shrink-0 px-2.5"
                    data-testid="remove-github-link-btn"
                  >
                    <ProjectIcon name="unlink" className="size-3.5" />
                    <span className="sm:sr-only">{t('linkRemoveBtn')}</span>
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {links.length > 0 && (
        <div
          className="space-y-2 rounded-md border border-border/80 bg-background/80 p-2.5 text-xs"
          data-testid="github-pr-summary-panel"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Badge variant="brand" className="h-5 px-1.5 text-[11px]" data-testid="github-pr-summary-ai-badge">
                {t('aiBadge')}
              </Badge>
              <span className="font-medium text-foreground">{t('aiSummaryTitle')}</span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={aiPrSummary.isPending}
              loading={aiPrSummary.isPending}
              onClick={() => aiPrSummary.mutate()}
              className="min-h-11 px-3 text-xs"
              data-testid="github-pr-summary-btn"
            >
              {aiPrSummary.data ? t('aiSummaryRefreshBtn') : t('aiSummaryBtn')}
            </Button>
          </div>
          {aiPrSummary.error && <ErrorText>{errorMessage(aiPrSummary.error)}</ErrorText>}
          {aiPrSummary.data && (
            <div className="space-y-1">
              {aiPrSummary.data.ai === 'used' && aiPrSummary.data.summary ? (
                <p className="break-words text-foreground" data-testid="github-pr-summary-text">
                  {aiPrSummary.data.summary}
                </p>
              ) : (
                <>
                  {aiPrSummary.data.fallbackSummary && (
                    <p className="break-words text-foreground" data-testid="github-pr-summary-fallback">
                      {aiPrSummary.data.fallbackSummary}
                    </p>
                  )}
                  <p className="text-[11px] text-muted-foreground">
                    {aiPrSummary.data.ai === 'busy' ? t('aiBusyNotice') : t('aiFallbackNotice')}
                  </p>
                </>
              )}
              <p className="text-[11px] text-muted-foreground">{t('aiSummaryHint')}</p>
            </div>
          )}
        </div>
      )}

      {canWrite && (
        <form onSubmit={handleSubmit} className="space-y-2 border-t border-border/70 pt-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor={urlInputId} className="text-xs font-medium text-foreground">
              {t('linkUrlLabel')}
            </Label>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={aiIssueMatch.isPending}
              loading={aiIssueMatch.isPending}
              onClick={() => aiIssueMatch.mutate()}
              className="min-h-11 px-3 text-xs"
              data-testid="github-issue-match-btn"
            >
              <Badge variant="brand" className="mr-1.5 h-5 px-1.5 text-[11px]">
                {t('aiBadge')}
              </Badge>
              <span>{t('aiIssueMatchBtn')}</span>
            </Button>
          </div>
          {aiIssueMatch.error && <ErrorText>{errorMessage(aiIssueMatch.error)}</ErrorText>}
          {aiIssueMatch.data && (
            <div
              className="space-y-2 rounded-md border border-border/80 bg-background/80 p-2.5 text-xs"
              data-testid="github-issue-match-panel"
            >
              <p className="font-medium text-foreground">{t('aiIssueMatchTitle')}</p>
              {aiIssueMatch.data.cachedOnly && (
                <p className="text-[11px] text-muted-foreground" data-testid="github-issue-match-cached-hint">
                  {t('aiIssueMatchCachedOnlyHint')}
                </p>
              )}
              {aiIssueMatch.data.ai !== 'used' && aiIssueMatch.data.candidates.length > 0 && (
                <p className="text-[11px] text-muted-foreground">
                  {aiIssueMatch.data.ai === 'busy' ? t('aiBusyNotice') : t('aiMatchFallbackNotice')}
                </p>
              )}
              {aiIssueMatch.data.candidates.length === 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="github-issue-match-empty">
                  {t('aiIssueMatchEmpty')}
                </p>
              ) : (
                <ul className="space-y-2">
                  {aiIssueMatch.data.candidates.map((cand) => {
                    const safeHref = safeGitItemUrl(cand.externalUrl);
                    const parsedCand = parseGitItemUrl(cand.externalUrl);
                    const candLabel = parsedCand
                      ? `${gitProviderDisplayName(parsedCand.provider)} ${t('linkTypeIssue')} #${cand.externalNumber}`
                      : `${t('linkTypeIssue')} #${cand.externalNumber}`;
                    return (
                      <li
                        key={cand.candidateId}
                        className="flex flex-col gap-2 rounded border border-border bg-background p-2 sm:flex-row sm:items-center sm:justify-between"
                        data-testid="github-issue-match-candidate"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="outline" className="h-5 px-1.5 font-mono text-[11px]">
                              {candLabel}
                            </Badge>
                            <Badge
                              variant={cand.deterministic ? 'secondary' : 'brand'}
                              className="h-5 px-1.5 text-[11px]"
                            >
                              {cand.deterministic ? t('aiDeterministicBadge') : t('aiBadge')}
                            </Badge>
                            <Badge
                              variant="warning"
                              className="h-5 px-1.5 text-[11px]"
                              title={t('taintedHint')}
                              data-testid="github-issue-match-tainted-badge"
                            >
                              {t('taintedBadge')}
                            </Badge>
                          </div>
                          {safeHref ? (
                            <a
                              href={safeHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex min-h-11 items-center rounded break-words font-medium text-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                            >
                              {cand.externalTitle}
                            </a>
                          ) : (
                            <p className="break-words font-medium text-foreground">{cand.externalTitle}</p>
                          )}
                          {cand.reason && (
                            <p className="text-[11px] text-muted-foreground">{cand.reason}</p>
                          )}
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={addLink.isPending}
                          onClick={() =>
                            addLink.mutate({
                              projectId,
                              taskId,
                              url: cand.externalUrl,
                              idempotencyKey: crypto.randomUUID(),
                            })
                          }
                          className="min-h-11 shrink-0 px-3 text-xs"
                          data-testid="github-issue-match-confirm-btn"
                        >
                          {t('aiIssueMatchConfirmBtn')}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              {...fieldControl(urlInputId, { error: Boolean(urlError) })}
              type="url"
              value={urlDraft}
              onChange={(e) => {
                setUrlDraft(e.target.value);
                if (urlError) setUrlError(null);
              }}
              placeholder={t('linkUrlPlaceholder')}
              className="min-h-11 flex-1 text-xs sm:min-h-9"
              data-testid="github-link-url-input"
            />
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={!urlDraft.trim() || addLink.isPending}
              loading={addLink.isPending}
              className="min-h-11 shrink-0 px-3 sm:min-h-9"
              data-testid="github-link-add-btn"
            >
              <ProjectIcon name="plus" className="size-3.5" />
              <span>{t('linkAddBtn')}</span>
            </Button>
          </div>
          <FieldError id={urlInputId}>{urlError}</FieldError>
          {addLink.error && <ErrorText>{errorMessage(addLink.error)}</ErrorText>}
          {removeLink.error && <ErrorText>{errorMessage(removeLink.error)}</ErrorText>}
        </form>
      )}

      <Dialog open={createDialogOpen} onOpenChange={setCreateDialogOpen}>
        <DialogContent data-testid="github-create-issue-dialog" closeLabel={tc('close')}>
          <DialogHeader>
            <DialogTitle>{t('createIssueDialogTitle')}</DialogTitle>
            <DialogDescription>{t('createIssueDialogDesc')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor={repoSelectId} className="text-xs font-medium">
                {t('createIssueRepoLabel')}
              </Label>
              <NativeSelect
                id={repoSelectId}
                value={effectiveRepo}
                onChange={(e) => setSelectedRepo(e.target.value)}
                disabled={boundRepos.length <= 1 || createIssue.isPending}
                className="w-full text-xs [&_select]:min-h-11"
                data-testid="github-create-issue-repo-select"
              >
                {boundRepos.map((repo) => (
                  <NativeSelectOption key={repo.id} value={repo.repoFullName}>
                    {repo.repoFullName}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            {taskTitle && (
              <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
                <div className="flex items-center gap-2">
                  <p className="text-[11px] font-medium text-muted-foreground">{t('createIssuePreviewLabel')}</p>
                  {taskKey && (
                    <Badge variant="outline" className="font-mono text-[10px]">
                      {taskKey}
                    </Badge>
                  )}
                </div>
                <p className="mt-0.5 break-words font-medium text-foreground">{taskTitle}</p>
              </div>
            )}
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={includeDescription}
                onCheckedChange={(checked) => setIncludeDescription(checked === true)}
                data-testid="github-create-issue-include-desc"
              />
              <span>{t('createIssueIncludeDescLabel')}</span>
            </label>
            {createIssue.error && <ErrorText>{errorMessage(createIssue.error)}</ErrorText>}
          </div>
          <DialogFooter className="gap-2 sm:gap-2">
            <DialogClose render={<Button type="button" variant="outline" className="min-h-11 sm:min-h-9" />}>
              {tc('cancel')}
            </DialogClose>
            <Button
              type="button"
              disabled={!effectiveRepo || createIssue.isPending}
              loading={createIssue.isPending}
              onClick={() =>
                createIssue.mutate({
                  projectId,
                  taskId,
                  ...(effectiveRepo ? { repoFullName: effectiveRepo } : {}),
                  includeDescription,
                  confirmed: true,
                  idempotencyKey: crypto.randomUUID(),
                })
              }
              className="min-h-11 sm:min-h-9"
              data-testid="github-create-issue-confirm-btn"
            >
              {t('createIssueConfirmBtn')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
