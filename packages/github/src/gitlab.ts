// SPDX-License-Identifier: AGPL-3.0-only
// Fixed-host GitLab.com REST v4 client, constant-time webhook token verifier, URL canonicalizer, and webhook parser (#7031, #7026).
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { GithubExternalItem, GithubTransport, GithubTransportResponse } from './client.ts';
import { GithubError } from './errors.ts';
import {
  normalizeGitlabRepoPath,
  sanitizeBranchName,
  sanitizeCommitMessage,
  sanitizeCommitSha,
  sanitizeGitDetailsUrl,
  sanitizeGithubLogin,
  sanitizeGithubMultilineSnippet,
  sanitizeGithubText,
} from './sanitize.ts';

export const GITLAB_HOSTS = ['gitlab.com'] as const;
export const GITLAB_API_BASE_URL = 'https://gitlab.com/api/v4';
export const GITLAB_ALLOWED_WEBHOOK_EVENTS = [
  'Merge Request Hook',
  'Issue Hook',
  'Push Hook',
  'Pipeline Hook',
] as const;

export type GitlabAllowedWebhookEvent = (typeof GITLAB_ALLOWED_WEBHOOK_EVENTS)[number];

const GITLAB_ITEM_URL_RE =
  /^https:\/\/gitlab\.com\/([A-Za-z0-9_.-]{1,100}(?:\/[A-Za-z0-9_.-]{1,100}){1,10})\/-\/(issues|merge_requests)\/([1-9][0-9]{0,8})(?:[?#].*)?$/;
const ZERO_SHA = '0000000000000000000000000000000000000000';

export function isAllowedGitlabWebhookEvent(eventType: string): eventType is GitlabAllowedWebhookEvent {
  return (GITLAB_ALLOWED_WEBHOOK_EVENTS as readonly string[]).includes(eventType);
}

// Constant-time verification on SHA-256 digests so secret length never leaks through timing.
export function verifyGitlabWebhookToken(
  headerToken: string | undefined,
  secret: string,
): boolean {
  if (!headerToken || !secret) return false;
  const a = createHash('sha256').update(headerToken, 'utf8').digest();
  const b = createHash('sha256').update(secret, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export interface ParsedGitlabItemUrl {
  readonly provider: 'gitlab';
  readonly repoFullName: string;
  readonly kind: 'issue' | 'pull_request';
  readonly externalNumber: number;
  readonly canonicalUrl: string;
}

export function canonicalGitlabItemUrl(
  repoFullName: string,
  kind: 'issue' | 'pull_request',
  externalNumber: number,
  candidateUrl?: string | null,
): string | null {
  const normalizedRepo = normalizeGitlabRepoPath(repoFullName);
  if (!normalizedRepo || !Number.isInteger(externalNumber) || externalNumber < 1) return null;
  const segment = kind === 'issue' ? 'issues' : 'merge_requests';
  if (candidateUrl) {
    const match = GITLAB_ITEM_URL_RE.exec(candidateUrl.trim());
    if (match) {
      const urlRepo = normalizeGitlabRepoPath(match[1] ?? '');
      const urlSegment = match[2];
      const urlNum = Number(match[3]);
      if (urlRepo && urlRepo.toLowerCase() === normalizedRepo.toLowerCase() && urlSegment === segment && urlNum === externalNumber) {
        return `https://gitlab.com/${normalizedRepo}/-/${segment}/${externalNumber}`;
      }
    }
  }
  return `https://gitlab.com/${normalizedRepo}/-/${segment}/${externalNumber}`;
}

export function parseGitlabItemUrl(rawUrl: string): ParsedGitlabItemUrl | null {
  const match = GITLAB_ITEM_URL_RE.exec(rawUrl.trim());
  if (!match) return null;
  const repoFullName = normalizeGitlabRepoPath(match[1] ?? '');
  if (!repoFullName) return null;
  const segment = match[2] === 'issues' ? 'issues' : 'merge_requests';
  const kind: 'issue' | 'pull_request' = segment === 'issues' ? 'issue' : 'pull_request';
  const externalNumber = Number(match[3]);
  if (!Number.isInteger(externalNumber) || externalNumber < 1) return null;
  return {
    provider: 'gitlab',
    repoFullName,
    kind,
    externalNumber,
    canonicalUrl: `https://gitlab.com/${repoFullName}/-/${segment}/${externalNumber}`,
  };
}

export function canonicalGitlabPipelineUrl(
  repoFullName: string,
  pipelineId: number,
  candidateUrl?: string | null,
): string | null {
  const normalizedRepo = normalizeGitlabRepoPath(repoFullName);
  if (!normalizedRepo || !Number.isSafeInteger(pipelineId) || pipelineId < 1) return null;
  const canonical = `https://gitlab.com/${normalizedRepo}/-/pipelines/${pipelineId}`;
  if (candidateUrl !== undefined && candidateUrl !== null && candidateUrl.trim().length > 0) {
    const safeCandidate = sanitizeGitDetailsUrl(candidateUrl, 'gitlab');
    if (!safeCandidate) return null;
    try {
      const parsed = new URL(safeCandidate);
      const marker = '/-/pipelines/';
      const idx = parsed.pathname.indexOf(marker);
      if (idx <= 1) return null;
      const urlRepo = normalizeGitlabRepoPath(parsed.pathname.slice(1, idx));
      const rest = parsed.pathname.slice(idx + marker.length);
      if (!/^[1-9][0-9]{0,12}$/.test(rest)) return null;
      if (!urlRepo || urlRepo.toLowerCase() !== normalizedRepo.toLowerCase() || Number(rest) !== pipelineId) {
        return null;
      }
      return sanitizeGitDetailsUrl(canonical, 'gitlab');
    } catch {
      return null;
    }
  }
  return sanitizeGitDetailsUrl(canonical, 'gitlab');
}

export interface GitlabRepoSummary {
  readonly externalRepoId: string;
  readonly repoFullName: string;
  readonly defaultBranch: string;
  readonly privateRepo: boolean;
}

export interface GitlabPatAccountSummary {
  readonly accountId: string;
  readonly accountLogin: string;
  readonly repos: readonly GitlabRepoSummary[];
}

export interface GitlabExternalItem extends GithubExternalItem {
  readonly latestCommitSha?: string | null | undefined;
  readonly latestCommitMessage?: string | null | undefined;
}

export interface ParsedGitlabIssueWebhookEvent {
  readonly provider: 'gitlab';
  readonly eventType: 'issues';
  readonly action: 'opened' | 'edited' | 'closed' | 'reopened' | 'other';
  readonly externalRepoId: string;
  readonly repoFullName: string;
  readonly number: number;
  readonly title: string;
  readonly bodySnippet: string;
  readonly externalState: 'open' | 'closed';
  readonly externalUrl: string;
  readonly authorLogin: string | null;
  readonly updatedAt: string | null;
  readonly latestCommitSha: null;
  readonly latestCommitMessage: null;
}

export interface ParsedGitlabMrWebhookEvent {
  readonly provider: 'gitlab';
  readonly eventType: 'pull_request';
  readonly action:
    | 'opened'
    | 'edited'
    | 'closed'
    | 'reopened'
    | 'ready_for_review'
    | 'converted_to_draft'
    | 'synchronize'
    | 'other';
  readonly externalRepoId: string;
  readonly repoFullName: string;
  readonly number: number;
  readonly title: string;
  readonly bodySnippet: string;
  readonly externalState: 'open' | 'closed' | 'merged' | 'draft';
  readonly draft: boolean;
  readonly merged: boolean;
  readonly branchName: string | null;
  readonly externalUrl: string;
  readonly authorLogin: string | null;
  readonly updatedAt: string | null;
  readonly latestCommitSha: string | null;
  readonly latestCommitMessage: string | null;
}

export interface ParsedGitlabMrReviewWebhookEvent {
  readonly provider: 'gitlab';
  readonly eventType: 'pull_request_review';
  readonly action: 'submitted' | 'dismissed';
  readonly externalRepoId: string;
  readonly repoFullName: string;
  readonly number: number;
  readonly reviewState: 'pending' | 'approved' | 'changes_requested' | 'commented';
  readonly branchName: string | null;
  readonly externalUrl: string;
  readonly authorLogin: string | null;
  readonly submittedAt: string | null;
}

export interface ParsedGitlabPipelineWebhookEvent {
  readonly provider: 'gitlab';
  readonly eventType: 'check_suite';
  readonly action: 'completed' | 'requested';
  readonly externalRepoId: string;
  readonly repoFullName: string;
  readonly pipelineId: number;
  readonly ciState: 'pending' | 'success' | 'failure' | 'neutral';
  readonly ciDetailsUrl: string | null;
  readonly headBranch: string | null;
  readonly latestCommitSha: string | null;
  readonly pullRequestNumbers: readonly number[];
  readonly updatedAt: string | null;
}

export interface ParsedGitlabPushWebhookEvent {
  readonly provider: 'gitlab';
  readonly eventType: 'push';
  readonly externalRepoId: string;
  readonly repoFullName: string;
  readonly branchName: string | null;
  readonly deleted: boolean;
  readonly commitMessages: readonly string[];
  readonly senderLogin: string | null;
  readonly latestCommitSha: string | null;
  readonly latestCommitMessage: string | null;
}

export type ParsedGitlabWebhookEvent =
  | ParsedGitlabIssueWebhookEvent
  | ParsedGitlabMrWebhookEvent
  | ParsedGitlabMrReviewWebhookEvent
  | ParsedGitlabPipelineWebhookEvent
  | ParsedGitlabPushWebhookEvent;

const zGitlabProjectRef = z.object({
  id: z.number().int().positive(),
  path_with_namespace: z.string().max(260),
  default_branch: z.string().max(255).nullable().optional(),
});

const zGitlabUserRef = z.object({
  username: z.string().max(120).optional(),
});

const zGitlabLastCommit = z.object({
  id: z.string().max(64).optional(),
  message: z.string().max(4096).optional(),
});

const zGitlabMrWebhook = z.object({
  project: zGitlabProjectRef,
  user: zGitlabUserRef.optional(),
  object_attributes: z.object({
    iid: z.number().int().positive(),
    title: z.string().max(1000).optional(),
    description: z.string().max(65_536).nullable().optional(),
    state: z.string().max(40).optional(),
    action: z.string().max(40).optional(),
    draft: z.boolean().optional(),
    work_in_progress: z.boolean().optional(),
    source_branch: z.string().max(300).optional(),
    url: z.string().max(500).optional(),
    updated_at: z.string().max(64).nullable().optional(),
    last_commit: zGitlabLastCommit.nullable().optional(),
  }),
  changes: z
    .object({
      draft: z
        .object({
          previous: z.boolean().optional(),
          current: z.boolean().optional(),
        })
        .optional(),
    })
    .optional(),
});

const zGitlabPipelineMrRef = z.object({
  iid: z.number().int().positive(),
  source_branch: z.string().max(300).nullable().optional(),
});

const zGitlabPipelineWebhook = z.object({
  project: zGitlabProjectRef,
  object_attributes: z.object({
    id: z.number().int().positive(),
    ref: z.string().max(300).nullable().optional(),
    sha: z.string().max(64).nullable().optional(),
    status: z.string().max(40),
    url: z.string().max(4096).nullable().optional(),
    created_at: z.string().max(64).nullable().optional(),
    finished_at: z.string().max(64).nullable().optional(),
    updated_at: z.string().max(64).nullable().optional(),
    merge_request: zGitlabPipelineMrRef.nullable().optional(),
  }),
  merge_request: zGitlabPipelineMrRef.nullable().optional(),
});

const zGitlabIssueWebhook = z.object({
  project: zGitlabProjectRef,
  user: zGitlabUserRef.optional(),
  object_attributes: z.object({
    iid: z.number().int().positive(),
    title: z.string().max(1000),
    description: z.string().max(65_536).nullable().optional(),
    state: z.string().max(40),
    action: z.string().max(40).optional(),
    url: z.string().max(500).optional(),
    updated_at: z.string().max(64).nullable().optional(),
  }),
});

const zGitlabPushWebhook = z.object({
  ref: z.string().max(300),
  after: z.string().max(64).optional(),
  user_username: z.string().max(120).optional(),
  project: zGitlabProjectRef,
  commits: z.array(zGitlabLastCommit).max(50).optional(),
});

export function parseGitlabWebhookPayload(
  eventType: string,
  rawBody: Uint8Array | Buffer | string,
): ParsedGitlabWebhookEvent | null {
  let json: unknown;
  try {
    const rawText = typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8');
    json = JSON.parse(rawText);
  } catch {
    return null;
  }

  if (eventType === 'Merge Request Hook') {
    const parsed = zGitlabMrWebhook.safeParse(json);
    if (!parsed.success) return null;
    const d = parsed.data;
    const repo = normalizeGitlabRepoPath(d.project.path_with_namespace);
    if (!repo) return null;
    const oa = d.object_attributes;
    const externalUrl = canonicalGitlabItemUrl(repo, 'pull_request', oa.iid, oa.url);
    if (!externalUrl) return null;
    const rawAction = (oa.action ?? '').trim().toLowerCase();

    if (
      rawAction === 'approved' ||
      rawAction === 'approval' ||
      rawAction === 'unapproved' ||
      rawAction === 'unapproval'
    ) {
      const isApproved = rawAction === 'approved' || rawAction === 'approval';
      return {
        provider: 'gitlab',
        eventType: 'pull_request_review',
        action: isApproved ? 'submitted' : 'dismissed',
        externalRepoId: String(d.project.id),
        repoFullName: repo,
        number: oa.iid,
        reviewState: isApproved ? 'approved' : 'pending',
        branchName: sanitizeBranchName(oa.source_branch),
        externalUrl,
        authorLogin: sanitizeGithubLogin(d.user?.username),
        submittedAt: oa.updated_at ?? null,
      };
    }

    if (oa.title === undefined || oa.state === undefined) return null;
    const merged = oa.state === 'merged' || rawAction === 'merge';
    const draft = Boolean(oa.draft || oa.work_in_progress);
    const externalState: 'open' | 'closed' | 'merged' | 'draft' = merged
      ? 'merged'
      : oa.state === 'closed' || rawAction === 'close'
        ? 'closed'
        : draft
          ? 'draft'
          : 'open';

    let action: ParsedGitlabMrWebhookEvent['action'] = 'other';
    if (rawAction === 'open') action = 'opened';
    else if (rawAction === 'reopen') action = 'reopened';
    else if (rawAction === 'merge' || rawAction === 'close') action = 'closed';
    else if (rawAction === 'update') {
      if (d.changes?.draft?.previous === true && d.changes?.draft?.current === false) {
        action = 'ready_for_review';
      } else if (d.changes?.draft?.previous === false && d.changes?.draft?.current === true) {
        action = 'converted_to_draft';
      } else {
        action = 'edited';
      }
    }

    return {
      provider: 'gitlab',
      eventType: 'pull_request',
      action,
      externalRepoId: String(d.project.id),
      repoFullName: repo,
      number: oa.iid,
      title: sanitizeGithubText(oa.title, 300) || `MR !${oa.iid}`,
      bodySnippet: sanitizeGithubMultilineSnippet(oa.description ?? '', 8192),
      externalState,
      draft,
      merged,
      branchName: sanitizeBranchName(oa.source_branch),
      externalUrl,
      authorLogin: sanitizeGithubLogin(d.user?.username),
      updatedAt: oa.updated_at ?? null,
      latestCommitSha: sanitizeCommitSha(oa.last_commit?.id),
      latestCommitMessage: sanitizeCommitMessage(oa.last_commit?.message),
    };
  }

  if (eventType === 'Pipeline Hook') {
    const parsed = zGitlabPipelineWebhook.safeParse(json);
    if (!parsed.success) return null;
    const d = parsed.data;
    const repo = normalizeGitlabRepoPath(d.project.path_with_namespace);
    if (!repo) return null;
    const oa = d.object_attributes;
    const rawStatus = oa.status.trim().toLowerCase();
    let ciState: 'pending' | 'success' | 'failure' | 'neutral';
    if (
      rawStatus === 'pending' ||
      rawStatus === 'running' ||
      rawStatus === 'created' ||
      rawStatus === 'waiting_for_resource' ||
      rawStatus === 'preparing' ||
      rawStatus === 'scheduled'
    ) {
      ciState = 'pending';
    } else if (rawStatus === 'success') {
      ciState = 'success';
    } else if (rawStatus === 'failed') {
      ciState = 'failure';
    } else if (
      rawStatus === 'canceled' ||
      rawStatus === 'cancelled' ||
      rawStatus === 'skipped' ||
      rawStatus === 'manual'
    ) {
      ciState = 'neutral';
    } else {
      return null;
    }

    const mrRef = d.merge_request ?? oa.merge_request ?? null;
    const rawBranch = oa.ref ?? mrRef?.source_branch ?? null;
    const refBranch = rawBranch?.startsWith('refs/heads/') ? rawBranch.slice('refs/heads/'.length) : rawBranch;

    return {
      provider: 'gitlab',
      eventType: 'check_suite',
      action: ciState === 'pending' ? 'requested' : 'completed',
      externalRepoId: String(d.project.id),
      repoFullName: repo,
      pipelineId: oa.id,
      ciState,
      ciDetailsUrl: canonicalGitlabPipelineUrl(repo, oa.id, oa.url),
      headBranch: sanitizeBranchName(refBranch),
      latestCommitSha: sanitizeCommitSha(oa.sha),
      pullRequestNumbers: mrRef ? [mrRef.iid] : [],
      updatedAt: oa.finished_at ?? oa.updated_at ?? oa.created_at ?? null,
    };
  }

  if (eventType === 'Issue Hook') {
    const parsed = zGitlabIssueWebhook.safeParse(json);
    if (!parsed.success) return null;
    const d = parsed.data;
    const repo = normalizeGitlabRepoPath(d.project.path_with_namespace);
    if (!repo) return null;
    const oa = d.object_attributes;
    const externalUrl = canonicalGitlabItemUrl(repo, 'issue', oa.iid, oa.url);
    if (!externalUrl) return null;
    const rawAction = oa.action ?? '';
    const action: ParsedGitlabIssueWebhookEvent['action'] =
      rawAction === 'open'
        ? 'opened'
        : rawAction === 'reopen'
          ? 'reopened'
          : rawAction === 'close'
            ? 'closed'
            : rawAction === 'update'
              ? 'edited'
              : 'other';
    const externalState: 'open' | 'closed' = oa.state === 'closed' || rawAction === 'close' ? 'closed' : 'open';

    return {
      provider: 'gitlab',
      eventType: 'issues',
      action,
      externalRepoId: String(d.project.id),
      repoFullName: repo,
      number: oa.iid,
      title: sanitizeGithubText(oa.title, 300) || `Issue #${oa.iid}`,
      bodySnippet: sanitizeGithubMultilineSnippet(oa.description ?? '', 8192),
      externalState,
      externalUrl,
      authorLogin: sanitizeGithubLogin(d.user?.username),
      updatedAt: oa.updated_at ?? null,
      latestCommitSha: null,
      latestCommitMessage: null,
    };
  }

  if (eventType === 'Push Hook') {
    const parsed = zGitlabPushWebhook.safeParse(json);
    if (!parsed.success) return null;
    const d = parsed.data;
    const repo = normalizeGitlabRepoPath(d.project.path_with_namespace);
    if (!repo) return null;
    const refBranch = d.ref.startsWith('refs/heads/') ? d.ref.slice('refs/heads/'.length) : d.ref;
    const deleted = d.after === ZERO_SHA;
    const commits = (d.commits ?? []).slice(0, 20);
    const lastCommit = commits[commits.length - 1];
    const latestCommitSha = deleted ? null : sanitizeCommitSha(lastCommit?.id ?? d.after);
    const latestCommitMessage = deleted ? null : sanitizeCommitMessage(lastCommit?.message);

    return {
      provider: 'gitlab',
      eventType: 'push',
      externalRepoId: String(d.project.id),
      repoFullName: repo,
      branchName: sanitizeBranchName(refBranch),
      deleted,
      commitMessages: commits.map((c) => sanitizeGithubText(c.message ?? '', 400)).filter((m) => m.length > 0),
      senderLogin: sanitizeGithubLogin(d.user_username),
      latestCommitSha,
      latestCommitMessage,
    };
  }

  return null;
}

const zGitlabUserApi = z.object({
  id: z.number().int().positive(),
  username: z.string().min(1).max(120),
});

const zGitlabProjectApi = z.object({
  id: z.number().int().positive(),
  path_with_namespace: z.string().max(260),
  default_branch: z.string().max(255).nullable().optional(),
  visibility: z.string().max(40).optional(),
});

const zGitlabIssueApi = z.object({
  iid: z.number().int().positive(),
  title: z.string().max(1000),
  state: z.string().max(40),
  web_url: z.string().max(500).optional(),
  updated_at: z.string().max(64).nullable().optional(),
  author: z.object({ username: z.string().max(120).optional() }).nullable().optional(),
});

const zGitlabMrApi = z.object({
  iid: z.number().int().positive(),
  title: z.string().max(1000),
  state: z.string().max(40),
  draft: z.boolean().optional(),
  work_in_progress: z.boolean().optional(),
  source_branch: z.string().max(300).optional(),
  sha: z.string().max(64).nullable().optional(),
  web_url: z.string().max(500).optional(),
  updated_at: z.string().max(64).nullable().optional(),
  author: z.object({ username: z.string().max(120).optional() }).nullable().optional(),
});

function classifyGitlabHttpFailure(status: number, headers: Readonly<Record<string, string>> | undefined): GithubError {
  const retryRaw = headers?.['retry-after'];
  const retryAfterSeconds = retryRaw && /^\d+$/.test(retryRaw) ? Number(retryRaw) : undefined;
  if (status === 401) return new GithubError('credentials', 'GitLab credentials were rejected', { status });
  if (status === 429) {
    return new GithubError('rate_limited', 'GitLab API rate limit reached', { status, retryAfterSeconds });
  }
  if (status === 403) return new GithubError('forbidden', 'GitLab token lacks required project access', { status });
  if (status === 404) return new GithubError('not_found', 'GitLab resource was not found', { status });
  if (status === 400 || status === 422) {
    return new GithubError('bad_request', 'GitLab rejected the request parameters', { status });
  }
  return new GithubError('unreachable', `GitLab API returned HTTP ${status}`, { status });
}

export interface GitlabClient {
  inspectPatAndListProjects(token: string): Promise<GitlabPatAccountSummary>;
  getIssueOrMr(
    token: string,
    repoFullName: string,
    kind: 'issue' | 'pull_request',
    externalNumber: number,
  ): Promise<GitlabExternalItem>;
  findOpenMrForBranch(
    token: string,
    repoFullName: string,
    branchName: string,
  ): Promise<GitlabExternalItem | null>;
  listOpenIssues(
    token: string,
    repoFullName: string,
    limit?: number,
  ): Promise<GitlabExternalItem[]>;
  setIssueState(input: {
    readonly token: string;
    readonly repoFullName: string;
    readonly issueNumber: number;
    readonly state: 'open' | 'closed';
  }): Promise<GitlabExternalItem>;
  createIssue(input: {
    readonly token: string;
    readonly repoFullName: string;
    readonly title: string;
    readonly body?: string | undefined;
  }): Promise<GitlabExternalItem>;
}

export function createGitlabClient(options: { readonly transport: GithubTransport }): GitlabClient {
  async function callApi<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    token: string,
    schema: z.ZodType<T>,
    body?: string,
  ): Promise<T> {
    const cleanToken = token.trim();
    if (!cleanToken || cleanToken.length < 10) {
      throw new GithubError('credentials', 'GitLab personal access token is invalid');
    }
    if (!path.startsWith('/')) {
      throw new GithubError('bad_request', 'Invalid GitLab API path');
    }
    const url = `${GITLAB_API_BASE_URL}${path}`;
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== 'gitlab.com' || !parsedUrl.pathname.startsWith('/api/v4/')) {
      throw new GithubError('bad_request', 'Blocked non-GitLab API host');
    }

    let response: GithubTransportResponse;
    try {
      response = await options.transport({
        method,
        url,
        headers: {
          accept: 'application/json',
          'private-token': cleanToken,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body } : {}),
      });
    } catch (error) {
      if (error instanceof GithubError) throw error;
      throw new GithubError('unreachable', 'Failed to reach gitlab.com', { cause: error });
    }

    if (response.status < 200 || response.status >= 300) {
      throw classifyGitlabHttpFailure(response.status, response.headers);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(response.body);
    } catch (error) {
      throw new GithubError('invalid_response', 'GitLab API returned invalid JSON', { cause: error });
    }

    const result = schema.safeParse(parsedJson);
    if (!result.success) {
      throw new GithubError('invalid_response', 'GitLab API response did not match expected schema');
    }
    return result.data;
  }

  function encodeProjectPath(repoFullName: string): { repo: string; encoded: string } {
    const repo = normalizeGitlabRepoPath(repoFullName);
    if (!repo) throw new GithubError('bad_request', 'Invalid GitLab project path');
    return { repo, encoded: encodeURIComponent(repo) };
  }

  function mapMr(repo: string, res: z.infer<typeof zGitlabMrApi>, fallbackBranch?: string): GitlabExternalItem {
    const url = canonicalGitlabItemUrl(repo, 'pull_request', res.iid, res.web_url);
    if (!url) throw new GithubError('invalid_response', 'Invalid GitLab merge request URL');
    const isMerged = res.state === 'merged';
    const isDraft = Boolean(res.draft || res.work_in_progress);
    const state: 'open' | 'closed' | 'merged' | 'draft' = isMerged
      ? 'merged'
      : res.state === 'closed'
        ? 'closed'
        : isDraft
          ? 'draft'
          : 'open';
    return {
      kind: 'pull_request',
      repoFullName: repo,
      number: res.iid,
      externalUrl: url,
      externalTitle: sanitizeGithubText(res.title, 300) || `MR !${res.iid}`,
      externalState: state,
      branchName: sanitizeBranchName(res.source_branch) ?? fallbackBranch ?? null,
      authorLogin: sanitizeGithubLogin(res.author?.username),
      updatedAt: res.updated_at ?? null,
      latestCommitSha: sanitizeCommitSha(res.sha),
      latestCommitMessage: null,
    };
  }

  function mapIssue(repo: string, res: z.infer<typeof zGitlabIssueApi>): GitlabExternalItem {
    const url = canonicalGitlabItemUrl(repo, 'issue', res.iid, res.web_url);
    if (!url) throw new GithubError('invalid_response', 'Invalid GitLab issue URL');
    return {
      kind: 'issue',
      repoFullName: repo,
      number: res.iid,
      externalUrl: url,
      externalTitle: sanitizeGithubText(res.title, 300) || `Issue #${res.iid}`,
      externalState: res.state === 'closed' ? 'closed' : 'open',
      branchName: null,
      authorLogin: sanitizeGithubLogin(res.author?.username),
      updatedAt: res.updated_at ?? null,
    };
  }

  return {
    async inspectPatAndListProjects(token: string): Promise<GitlabPatAccountSummary> {
      const user = await callApi('GET', '/user', token, zGitlabUserApi);
      const rawProjects = await callApi(
        'GET',
        '/projects?membership=true&simple=true&order_by=last_activity_at&per_page=100',
        token,
        z.array(zGitlabProjectApi).max(200),
      );
      const repos: GitlabRepoSummary[] = [];
      for (const proj of rawProjects) {
        const repoFullName = normalizeGitlabRepoPath(proj.path_with_namespace);
        if (!repoFullName) continue;
        repos.push({
          externalRepoId: String(proj.id),
          repoFullName,
          defaultBranch: sanitizeBranchName(proj.default_branch) ?? 'main',
          privateRepo: proj.visibility !== 'public',
        });
      }
      return {
        accountId: String(user.id),
        accountLogin: sanitizeGithubLogin(user.username) ?? `user-${user.id}`,
        repos,
      };
    },

    async getIssueOrMr(
      token: string,
      repoFullName: string,
      kind: 'issue' | 'pull_request',
      externalNumber: number,
    ): Promise<GitlabExternalItem> {
      if (!Number.isInteger(externalNumber) || externalNumber < 1) {
        throw new GithubError('bad_request', 'Invalid GitLab issue or merge request number');
      }
      const { repo, encoded } = encodeProjectPath(repoFullName);
      if (kind === 'issue') {
        const res = await callApi('GET', `/projects/${encoded}/issues/${externalNumber}`, token, zGitlabIssueApi);
        return mapIssue(repo, res);
      }
      const res = await callApi('GET', `/projects/${encoded}/merge_requests/${externalNumber}`, token, zGitlabMrApi);
      return mapMr(repo, res);
    },

    async findOpenMrForBranch(
      token: string,
      repoFullName: string,
      branchName: string,
    ): Promise<GitlabExternalItem | null> {
      const { repo, encoded } = encodeProjectPath(repoFullName);
      const cleanBranch = sanitizeBranchName(branchName);
      if (!cleanBranch) return null;
      const list = await callApi(
        'GET',
        `/projects/${encoded}/merge_requests?source_branch=${encodeURIComponent(cleanBranch)}&state=opened&per_page=1`,
        token,
        z.array(zGitlabMrApi).max(5),
      );
      const first = list[0];
      return first ? mapMr(repo, first, cleanBranch) : null;
    },

    async listOpenIssues(
      token: string,
      repoFullName: string,
      limit = 20,
    ): Promise<GitlabExternalItem[]> {
      const capped = Math.min(Math.max(Math.trunc(limit), 1), 30);
      const { repo, encoded } = encodeProjectPath(repoFullName);
      const items = await callApi(
        'GET',
        `/projects/${encoded}/issues?state=opened&order_by=updated_at&per_page=${capped}`,
        token,
        z.array(zGitlabIssueApi).max(50),
      );
      return items.slice(0, capped).map((item) => mapIssue(repo, item));
    },

    async setIssueState(input): Promise<GitlabExternalItem> {
      if (!Number.isInteger(input.issueNumber) || input.issueNumber < 1) {
        throw new GithubError('bad_request', 'Invalid GitLab issue number');
      }
      if (input.state !== 'open' && input.state !== 'closed') {
        throw new GithubError('bad_request', 'Invalid GitLab issue state');
      }
      const { repo, encoded } = encodeProjectPath(input.repoFullName);
      const payload = JSON.stringify({ state_event: input.state === 'closed' ? 'close' : 'reopen' });
      const res = await callApi('PUT', `/projects/${encoded}/issues/${input.issueNumber}`, input.token, zGitlabIssueApi, payload);
      return mapIssue(repo, res);
    },

    async createIssue(input): Promise<GitlabExternalItem> {
      const { repo, encoded } = encodeProjectPath(input.repoFullName);
      const cleanTitle = input.title.trim().slice(0, 255);
      if (!cleanTitle) throw new GithubError('bad_request', 'GitLab issue title is empty');
      const payload = JSON.stringify({
        title: cleanTitle,
        ...(input.body?.trim() ? { description: input.body.trim().slice(0, 4000) } : {}),
      });
      const res = await callApi('POST', `/projects/${encoded}/issues`, input.token, zGitlabIssueApi, payload);
      return mapIssue(repo, res);
    },
  };
}
