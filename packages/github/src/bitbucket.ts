// SPDX-License-Identifier: AGPL-3.0-only
// Fixed-host Bitbucket Cloud REST 2.0 client, constant-time HMAC-SHA256 verifier, URL canonicalizer, and webhook parser (#7031, #7026).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { GithubExternalItem, GithubTransport, GithubTransportResponse } from './client.ts';
import { GithubError } from './errors.ts';
import {
  normalizeRepoFullName,
  sanitizeBranchName,
  sanitizeCommitMessage,
  sanitizeCommitSha,
  sanitizeGitDetailsUrl,
  sanitizeGithubLogin,
  sanitizeGithubMultilineSnippet,
  sanitizeGithubText,
} from './sanitize.ts';

export const BITBUCKET_HOSTS = ['api.bitbucket.org'] as const;
export const BITBUCKET_API_BASE_URL = 'https://api.bitbucket.org/2.0';
export const BITBUCKET_ALLOWED_WEBHOOK_EVENTS = [
  'pullrequest:created',
  'pullrequest:updated',
  'pullrequest:fulfilled',
  'pullrequest:rejected',
  'pullrequest:approved',
  'pullrequest:unapproved',
  'pullrequest:changes_request_created',
  'pullrequest:changes_request_removed',
  'issue:created',
  'issue:updated',
  'repo:push',
  'repo:commit_status_created',
  'repo:commit_status_updated',
] as const;

export type BitbucketAllowedWebhookEvent = (typeof BITBUCKET_ALLOWED_WEBHOOK_EVENTS)[number];

const BITBUCKET_SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/i;
const BITBUCKET_WORKSPACE_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const BITBUCKET_ITEM_URL_RE =
  /^https:\/\/bitbucket\.org\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/(issues|pull-requests)\/([1-9][0-9]{0,8})(?:[?#].*)?$/;
const BITBUCKET_CLOSED_ISSUE_STATES = new Set(['resolved', 'closed', 'invalid', 'duplicate', 'wontfix']);

export function isAllowedBitbucketWebhookEvent(eventType: string): eventType is BitbucketAllowedWebhookEvent {
  return (BITBUCKET_ALLOWED_WEBHOOK_EVENTS as readonly string[]).includes(eventType);
}

// Constant-time HMAC-SHA256 verification over exact raw request bytes (sha256=<hex>).
export function verifyBitbucketWebhookSignature(
  headerSig: string | undefined,
  rawBody: Uint8Array | Buffer | string,
  secret: string,
): boolean {
  if (!headerSig || !secret) return false;
  const match = BITBUCKET_SIGNATURE_RE.exec(headerSig.trim());
  if (!match) return false;
  const expectedBytes = Buffer.from(match[1] ?? '', 'hex');
  if (expectedBytes.length !== 32) return false;
  const payload = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const digest = createHmac('sha256', secret).update(payload).digest();
  return digest.length === expectedBytes.length && timingSafeEqual(digest, expectedBytes);
}

export interface ParsedBitbucketItemUrl {
  readonly provider: 'bitbucket';
  readonly repoFullName: string;
  readonly kind: 'issue' | 'pull_request';
  readonly externalNumber: number;
  readonly canonicalUrl: string;
}

export function canonicalBitbucketItemUrl(
  repoFullName: string,
  kind: 'issue' | 'pull_request',
  externalNumber: number,
  candidateUrl?: string | null,
): string | null {
  const normalizedRepo = normalizeRepoFullName(repoFullName);
  if (!normalizedRepo || !Number.isInteger(externalNumber) || externalNumber < 1) return null;
  const segment = kind === 'issue' ? 'issues' : 'pull-requests';
  if (candidateUrl) {
    const match = BITBUCKET_ITEM_URL_RE.exec(candidateUrl.trim());
    if (match) {
      const urlRepo = normalizeRepoFullName(`${match[1] ?? ''}/${match[2] ?? ''}`);
      const urlSegment = match[3];
      const urlNum = Number(match[4]);
      if (urlRepo && urlRepo.toLowerCase() === normalizedRepo.toLowerCase() && urlSegment === segment && urlNum === externalNumber) {
        return `https://bitbucket.org/${normalizedRepo}/${segment}/${externalNumber}`;
      }
    }
  }
  return `https://bitbucket.org/${normalizedRepo}/${segment}/${externalNumber}`;
}

export function parseBitbucketItemUrl(rawUrl: string): ParsedBitbucketItemUrl | null {
  const match = BITBUCKET_ITEM_URL_RE.exec(rawUrl.trim());
  if (!match) return null;
  const repoFullName = normalizeRepoFullName(`${match[1] ?? ''}/${match[2] ?? ''}`);
  if (!repoFullName) return null;
  const segment = match[3] === 'issues' ? 'issues' : 'pull-requests';
  const kind: 'issue' | 'pull_request' = segment === 'issues' ? 'issue' : 'pull_request';
  const externalNumber = Number(match[4]);
  if (!Number.isInteger(externalNumber) || externalNumber < 1) return null;
  return {
    provider: 'bitbucket',
    repoFullName,
    kind,
    externalNumber,
    canonicalUrl: `https://bitbucket.org/${repoFullName}/${segment}/${externalNumber}`,
  };
}

export interface BitbucketRepoSummary {
  readonly externalRepoId: string;
  readonly repoFullName: string;
  readonly defaultBranch: string;
  readonly privateRepo: boolean;
}

export interface BitbucketAccountSummary {
  readonly workspace: string;
  readonly repos: readonly BitbucketRepoSummary[];
}

export interface BitbucketExternalItem extends GithubExternalItem {
  readonly latestCommitSha?: string | null | undefined;
  readonly latestCommitMessage?: string | null | undefined;
}

export interface ParsedBitbucketIssueWebhookEvent {
  readonly provider: 'bitbucket';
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

export interface ParsedBitbucketPrWebhookEvent {
  readonly provider: 'bitbucket';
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

export interface ParsedBitbucketPrReviewWebhookEvent {
  readonly provider: 'bitbucket';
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

export interface ParsedBitbucketCommitStatusWebhookEvent {
  readonly provider: 'bitbucket';
  readonly eventType: 'check_suite';
  readonly action: 'completed' | 'requested';
  readonly externalRepoId: string;
  readonly repoFullName: string;
  readonly ciState: 'pending' | 'success' | 'failure' | 'neutral';
  readonly ciDetailsUrl: string | null;
  readonly headBranch: string | null;
  readonly latestCommitSha: string | null;
  readonly pullRequestNumbers: readonly number[];
  readonly updatedAt: string | null;
}

export interface ParsedBitbucketPushWebhookEvent {
  readonly provider: 'bitbucket';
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

export type ParsedBitbucketWebhookEvent =
  | ParsedBitbucketIssueWebhookEvent
  | ParsedBitbucketPrWebhookEvent
  | ParsedBitbucketPrReviewWebhookEvent
  | ParsedBitbucketCommitStatusWebhookEvent
  | ParsedBitbucketPushWebhookEvent;

function cleanBitbucketUuid(raw: string | null | undefined, fallback: string): string {
  const cleaned = (raw ?? '').trim().replace(/^\{|\}$/g, '');
  if (cleaned.length >= 1 && cleaned.length <= 128) return cleaned;
  return fallback.slice(0, 128);
}

const zBitbucketRepoRef = z.object({
  uuid: z.string().max(128).optional(),
  full_name: z.string().max(220),
});

const zBitbucketActorRef = z.object({
  nickname: z.string().max(120).optional(),
  username: z.string().max(120).optional(),
});

const zBitbucketPrWebhook = z.object({
  repository: zBitbucketRepoRef,
  actor: zBitbucketActorRef.optional(),
  pullrequest: z.object({
    id: z.number().int().positive(),
    title: z.string().max(1000),
    description: z.string().max(65_536).nullable().optional(),
    state: z.string().max(40).optional(),
    draft: z.boolean().optional(),
    updated_on: z.string().max(64).nullable().optional(),
    author: zBitbucketActorRef.nullable().optional(),
    links: z.object({ html: z.object({ href: z.string().max(500).optional() }).optional() }).optional(),
    source: z
      .object({
        branch: z.object({ name: z.string().max(300).optional() }).optional(),
        commit: z
          .object({
            hash: z.string().max(64).optional(),
            message: z.string().max(4096).optional(),
          })
          .optional(),
      })
      .optional(),
  }),
});

const zBitbucketPrReviewWebhook = z.object({
  repository: zBitbucketRepoRef,
  actor: zBitbucketActorRef.optional(),
  approval: z
    .object({
      date: z.string().max(64).nullable().optional(),
      user: zBitbucketActorRef.nullable().optional(),
    })
    .nullable()
    .optional(),
  changes_request: z
    .object({
      date: z.string().max(64).nullable().optional(),
      user: zBitbucketActorRef.nullable().optional(),
    })
    .nullable()
    .optional(),
  pullrequest: z.object({
    id: z.number().int().positive(),
    updated_on: z.string().max(64).nullable().optional(),
    links: z.object({ html: z.object({ href: z.string().max(500).optional() }).optional() }).optional(),
    source: z
      .object({
        branch: z.object({ name: z.string().max(300).optional() }).optional(),
      })
      .optional(),
  }),
});

const zBitbucketCommitStatusWebhook = z.object({
  repository: zBitbucketRepoRef,
  actor: zBitbucketActorRef.optional(),
  commit: z
    .object({
      hash: z.string().max(64).nullable().optional(),
    })
    .nullable()
    .optional(),
  commit_status: z.object({
    state: z.string().max(40),
    refname: z.string().max(300).nullable().optional(),
    url: z.string().max(4096).nullable().optional(),
    created_on: z.string().max(64).nullable().optional(),
    updated_on: z.string().max(64).nullable().optional(),
    commit: z
      .object({
        hash: z.string().max(64).nullable().optional(),
      })
      .nullable()
      .optional(),
  }),
});

const zBitbucketIssueWebhook = z.object({
  repository: zBitbucketRepoRef,
  actor: zBitbucketActorRef.optional(),
  issue: z.object({
    id: z.number().int().positive(),
    title: z.string().max(1000),
    state: z.string().max(40).optional(),
    updated_on: z.string().max(64).nullable().optional(),
    content: z.object({ raw: z.string().max(65_536).nullable().optional() }).nullable().optional(),
    reporter: zBitbucketActorRef.nullable().optional(),
    links: z.object({ html: z.object({ href: z.string().max(500).optional() }).optional() }).optional(),
  }),
});

const zBitbucketPushCommit = z.object({
  hash: z.string().max(64).optional(),
  message: z.string().max(4096).optional(),
});

const zBitbucketPushChange = z.object({
  closed: z.boolean().optional(),
  new: z
    .object({
      type: z.string().max(40).optional(),
      name: z.string().max(300).optional(),
      target: zBitbucketPushCommit.optional(),
    })
    .nullable()
    .optional(),
  old: z
    .object({
      type: z.string().max(40).optional(),
      name: z.string().max(300).optional(),
    })
    .nullable()
    .optional(),
  commits: z.array(zBitbucketPushCommit).max(50).optional(),
});

const zBitbucketPushWebhook = z.object({
  repository: zBitbucketRepoRef,
  actor: zBitbucketActorRef.optional(),
  push: z.object({
    changes: z.array(zBitbucketPushChange).max(20),
  }),
});

export function parseBitbucketWebhookPayload(
  eventType: string,
  rawBody: Uint8Array | Buffer | string,
): ParsedBitbucketWebhookEvent | null {
  let json: unknown;
  try {
    const rawText = typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8');
    json = JSON.parse(rawText);
  } catch {
    return null;
  }

  if (
    eventType === 'pullrequest:created' ||
    eventType === 'pullrequest:updated' ||
    eventType === 'pullrequest:fulfilled' ||
    eventType === 'pullrequest:rejected'
  ) {
    const parsed = zBitbucketPrWebhook.safeParse(json);
    if (!parsed.success) return null;
    const d = parsed.data;
    const repo = normalizeRepoFullName(d.repository.full_name);
    if (!repo) return null;
    const pr = d.pullrequest;
    const externalUrl = canonicalBitbucketItemUrl(repo, 'pull_request', pr.id, pr.links?.html?.href);
    if (!externalUrl) return null;
    const stateUpper = (pr.state ?? 'OPEN').toUpperCase();
    const merged = eventType === 'pullrequest:fulfilled' || stateUpper === 'MERGED';
    const declined = eventType === 'pullrequest:rejected' || stateUpper === 'DECLINED' || stateUpper === 'SUPERSEDED';
    const draft = Boolean(pr.draft);
    const externalState: 'open' | 'closed' | 'merged' | 'draft' = merged
      ? 'merged'
      : declined
        ? 'closed'
        : draft
          ? 'draft'
          : 'open';
    const action: ParsedBitbucketPrWebhookEvent['action'] =
      eventType === 'pullrequest:created'
        ? 'opened'
        : eventType === 'pullrequest:fulfilled' || eventType === 'pullrequest:rejected'
          ? 'closed'
          : 'edited';

    return {
      provider: 'bitbucket',
      eventType: 'pull_request',
      action,
      externalRepoId: cleanBitbucketUuid(d.repository.uuid, repo),
      repoFullName: repo,
      number: pr.id,
      title: sanitizeGithubText(pr.title, 300) || `PR #${pr.id}`,
      bodySnippet: sanitizeGithubMultilineSnippet(pr.description ?? '', 8192),
      externalState,
      draft,
      merged,
      branchName: sanitizeBranchName(pr.source?.branch?.name),
      externalUrl,
      authorLogin: sanitizeGithubLogin(pr.author?.nickname ?? pr.author?.username ?? d.actor?.nickname ?? d.actor?.username),
      updatedAt: pr.updated_on ?? null,
      latestCommitSha: sanitizeCommitSha(pr.source?.commit?.hash),
      latestCommitMessage: sanitizeCommitMessage(pr.source?.commit?.message),
    };
  }

  if (
    eventType === 'pullrequest:approved' ||
    eventType === 'pullrequest:unapproved' ||
    eventType === 'pullrequest:changes_request_created' ||
    eventType === 'pullrequest:changes_request_removed'
  ) {
    const parsed = zBitbucketPrReviewWebhook.safeParse(json);
    if (!parsed.success) return null;
    const d = parsed.data;
    const repo = normalizeRepoFullName(d.repository.full_name);
    if (!repo) return null;
    const pr = d.pullrequest;
    const externalUrl = canonicalBitbucketItemUrl(repo, 'pull_request', pr.id, pr.links?.html?.href);
    if (!externalUrl) return null;

    const action: 'submitted' | 'dismissed' =
      eventType === 'pullrequest:approved' || eventType === 'pullrequest:changes_request_created'
        ? 'submitted'
        : 'dismissed';
    const reviewState: 'pending' | 'approved' | 'changes_requested' | 'commented' =
      eventType === 'pullrequest:approved'
        ? 'approved'
        : eventType === 'pullrequest:changes_request_created'
          ? 'changes_requested'
          : 'pending';

    return {
      provider: 'bitbucket',
      eventType: 'pull_request_review',
      action,
      externalRepoId: cleanBitbucketUuid(d.repository.uuid, repo),
      repoFullName: repo,
      number: pr.id,
      reviewState,
      branchName: sanitizeBranchName(pr.source?.branch?.name),
      externalUrl,
      authorLogin: sanitizeGithubLogin(
        d.approval?.user?.nickname ??
          d.approval?.user?.username ??
          d.changes_request?.user?.nickname ??
          d.changes_request?.user?.username ??
          d.actor?.nickname ??
          d.actor?.username,
      ),
      submittedAt: d.approval?.date ?? d.changes_request?.date ?? pr.updated_on ?? null,
    };
  }

  if (eventType === 'repo:commit_status_created' || eventType === 'repo:commit_status_updated') {
    const parsed = zBitbucketCommitStatusWebhook.safeParse(json);
    if (!parsed.success) return null;
    const d = parsed.data;
    const repo = normalizeRepoFullName(d.repository.full_name);
    if (!repo) return null;
    const cs = d.commit_status;
    const stateUpper = cs.state.trim().toUpperCase();
    let ciState: 'pending' | 'success' | 'failure' | 'neutral';
    if (stateUpper === 'SUCCESSFUL') {
      ciState = 'success';
    } else if (stateUpper === 'FAILED' || stateUpper === 'STOPPED') {
      ciState = 'failure';
    } else if (stateUpper === 'INPROGRESS') {
      ciState = 'pending';
    } else {
      return null;
    }

    return {
      provider: 'bitbucket',
      eventType: 'check_suite',
      action: ciState === 'pending' ? 'requested' : 'completed',
      externalRepoId: cleanBitbucketUuid(d.repository.uuid, repo),
      repoFullName: repo,
      ciState,
      ciDetailsUrl: sanitizeGitDetailsUrl(cs.url ?? null, 'bitbucket'),
      headBranch: sanitizeBranchName(cs.refname),
      latestCommitSha: sanitizeCommitSha(cs.commit?.hash ?? d.commit?.hash),
      pullRequestNumbers: [],
      updatedAt: cs.updated_on ?? cs.created_on ?? null,
    };
  }

  if (eventType === 'issue:created' || eventType === 'issue:updated') {
    const parsed = zBitbucketIssueWebhook.safeParse(json);
    if (!parsed.success) return null;
    const d = parsed.data;
    const repo = normalizeRepoFullName(d.repository.full_name);
    if (!repo) return null;
    const issue = d.issue;
    const externalUrl = canonicalBitbucketItemUrl(repo, 'issue', issue.id, issue.links?.html?.href);
    if (!externalUrl) return null;
    const rawState = (issue.state ?? 'open').toLowerCase();
    const isClosed = BITBUCKET_CLOSED_ISSUE_STATES.has(rawState);
    const externalState: 'open' | 'closed' = isClosed ? 'closed' : 'open';
    const action: ParsedBitbucketIssueWebhookEvent['action'] =
      eventType === 'issue:created' ? 'opened' : isClosed ? 'closed' : 'edited';

    return {
      provider: 'bitbucket',
      eventType: 'issues',
      action,
      externalRepoId: cleanBitbucketUuid(d.repository.uuid, repo),
      repoFullName: repo,
      number: issue.id,
      title: sanitizeGithubText(issue.title, 300) || `Issue #${issue.id}`,
      bodySnippet: sanitizeGithubMultilineSnippet(issue.content?.raw ?? '', 8192),
      externalState,
      externalUrl,
      authorLogin: sanitizeGithubLogin(
        issue.reporter?.nickname ?? issue.reporter?.username ?? d.actor?.nickname ?? d.actor?.username,
      ),
      updatedAt: issue.updated_on ?? null,
      latestCommitSha: null,
      latestCommitMessage: null,
    };
  }

  if (eventType === 'repo:push') {
    const parsed = zBitbucketPushWebhook.safeParse(json);
    if (!parsed.success) return null;
    const d = parsed.data;
    const repo = normalizeRepoFullName(d.repository.full_name);
    if (!repo) return null;
    const change =
      d.push.changes.find((c) => c.new?.type === 'branch' || c.old?.type === 'branch') ?? d.push.changes[0];
    if (!change) return null;
    const deleted = Boolean(change.closed || !change.new);
    const branchRaw = change.new?.name ?? change.old?.name ?? null;
    const commits = (change.commits ?? []).slice(0, 20);
    const headCommit = change.new?.target ?? commits[0];
    const commitMessages = commits
      .map((c) => sanitizeGithubText(c.message ?? '', 400))
      .filter((m) => m.length > 0);
    if (commitMessages.length === 0 && headCommit?.message) {
      const msg = sanitizeGithubText(headCommit.message, 400);
      if (msg) commitMessages.push(msg);
    }

    return {
      provider: 'bitbucket',
      eventType: 'push',
      externalRepoId: cleanBitbucketUuid(d.repository.uuid, repo),
      repoFullName: repo,
      branchName: sanitizeBranchName(branchRaw),
      deleted,
      commitMessages,
      senderLogin: sanitizeGithubLogin(d.actor?.nickname ?? d.actor?.username),
      latestCommitSha: deleted ? null : sanitizeCommitSha(headCommit?.hash),
      latestCommitMessage: deleted ? null : sanitizeCommitMessage(headCommit?.message),
    };
  }

  return null;
}

const zBitbucketRepoApi = z.object({
  uuid: z.string().max(128).optional(),
  full_name: z.string().max(220),
  mainbranch: z.object({ name: z.string().max(255).optional() }).nullable().optional(),
  is_private: z.boolean().optional(),
});

const zBitbucketRepoListApi = z.object({
  values: z.array(zBitbucketRepoApi).max(200),
});

const zBitbucketIssueApi = z.object({
  id: z.number().int().positive(),
  title: z.string().max(1000),
  state: z.string().max(40).optional(),
  updated_on: z.string().max(64).nullable().optional(),
  reporter: zBitbucketActorRef.nullable().optional(),
  links: z.object({ html: z.object({ href: z.string().max(500).optional() }).optional() }).optional(),
});

const zBitbucketIssueListApi = z.object({
  values: z.array(zBitbucketIssueApi).max(50),
});

const zBitbucketPrApi = z.object({
  id: z.number().int().positive(),
  title: z.string().max(1000),
  state: z.string().max(40).optional(),
  draft: z.boolean().optional(),
  updated_on: z.string().max(64).nullable().optional(),
  author: zBitbucketActorRef.nullable().optional(),
  links: z.object({ html: z.object({ href: z.string().max(500).optional() }).optional() }).optional(),
  source: z
    .object({
      branch: z.object({ name: z.string().max(300).optional() }).optional(),
      commit: z.object({ hash: z.string().max(64).optional() }).optional(),
    })
    .optional(),
});

const zBitbucketPrListApi = z.object({
  values: z.array(zBitbucketPrApi).max(10),
});

function classifyBitbucketHttpFailure(status: number, headers: Readonly<Record<string, string>> | undefined): GithubError {
  const retryRaw = headers?.['retry-after'];
  const retryAfterSeconds = retryRaw && /^\d+$/.test(retryRaw) ? Number(retryRaw) : undefined;
  if (status === 401) return new GithubError('credentials', 'Bitbucket credentials were rejected', { status });
  if (status === 429) {
    return new GithubError('rate_limited', 'Bitbucket API rate limit reached', { status, retryAfterSeconds });
  }
  if (status === 403) return new GithubError('forbidden', 'Bitbucket token lacks required repository access', { status });
  if (status === 404) return new GithubError('not_found', 'Bitbucket resource was not found', { status });
  if (status === 400 || status === 422) {
    return new GithubError('bad_request', 'Bitbucket rejected the request parameters', { status });
  }
  return new GithubError('unreachable', `Bitbucket API returned HTTP ${status}`, { status });
}

export interface BitbucketClient {
  inspectTokenAndListRepos(token: string, workspace: string): Promise<BitbucketAccountSummary>;
  getIssueOrPr(
    token: string,
    repoFullName: string,
    kind: 'issue' | 'pull_request',
    externalNumber: number,
  ): Promise<BitbucketExternalItem>;
  findOpenPrForBranch(
    token: string,
    repoFullName: string,
    branchName: string,
  ): Promise<BitbucketExternalItem | null>;
  listOpenIssues(
    token: string,
    repoFullName: string,
    limit?: number,
  ): Promise<BitbucketExternalItem[]>;
  setIssueState(input: {
    readonly token: string;
    readonly repoFullName: string;
    readonly issueNumber: number;
    readonly state: 'open' | 'closed';
  }): Promise<BitbucketExternalItem>;
  createIssue(input: {
    readonly token: string;
    readonly repoFullName: string;
    readonly title: string;
    readonly body?: string | undefined;
  }): Promise<BitbucketExternalItem>;
}

export function createBitbucketClient(options: { readonly transport: GithubTransport }): BitbucketClient {
  async function callApi<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    token: string,
    schema: z.ZodType<T>,
    body?: string,
  ): Promise<T> {
    const cleanToken = token.trim();
    if (!cleanToken || cleanToken.length < 10) {
      throw new GithubError('credentials', 'Bitbucket access token is invalid');
    }
    if (!path.startsWith('/')) {
      throw new GithubError('bad_request', 'Invalid Bitbucket API path');
    }
    const url = `${BITBUCKET_API_BASE_URL}${path}`;
    const parsedUrl = new URL(url);
    if (
      parsedUrl.protocol !== 'https:' ||
      parsedUrl.hostname !== 'api.bitbucket.org' ||
      !parsedUrl.pathname.startsWith('/2.0/')
    ) {
      throw new GithubError('bad_request', 'Blocked non-Bitbucket API host');
    }

    let response: GithubTransportResponse;
    try {
      response = await options.transport({
        method,
        url,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${cleanToken}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body } : {}),
      });
    } catch (error) {
      if (error instanceof GithubError) throw error;
      throw new GithubError('unreachable', 'Failed to reach api.bitbucket.org', { cause: error });
    }

    if (response.status < 200 || response.status >= 300) {
      throw classifyBitbucketHttpFailure(response.status, response.headers);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(response.body);
    } catch (error) {
      throw new GithubError('invalid_response', 'Bitbucket API returned invalid JSON', { cause: error });
    }

    const result = schema.safeParse(parsedJson);
    if (!result.success) {
      throw new GithubError('invalid_response', 'Bitbucket API response did not match expected schema');
    }
    return result.data;
  }

  function encodeRepoPath(repoFullName: string): { repo: string; encoded: string } {
    const repo = normalizeRepoFullName(repoFullName);
    if (!repo) throw new GithubError('bad_request', 'Invalid Bitbucket repository name');
    const [workspace, slug] = repo.split('/') as [string, string];
    return { repo, encoded: `${encodeURIComponent(workspace)}/${encodeURIComponent(slug)}` };
  }

  function mapIssue(repo: string, res: z.infer<typeof zBitbucketIssueApi>): BitbucketExternalItem {
    const url = canonicalBitbucketItemUrl(repo, 'issue', res.id, res.links?.html?.href);
    if (!url) throw new GithubError('invalid_response', 'Invalid Bitbucket issue URL');
    const isClosed = BITBUCKET_CLOSED_ISSUE_STATES.has((res.state ?? 'open').toLowerCase());
    return {
      kind: 'issue',
      repoFullName: repo,
      number: res.id,
      externalUrl: url,
      externalTitle: sanitizeGithubText(res.title, 300) || `Issue #${res.id}`,
      externalState: isClosed ? 'closed' : 'open',
      branchName: null,
      authorLogin: sanitizeGithubLogin(res.reporter?.nickname ?? res.reporter?.username),
      updatedAt: res.updated_on ?? null,
    };
  }

  function mapPr(repo: string, res: z.infer<typeof zBitbucketPrApi>, fallbackBranch?: string): BitbucketExternalItem {
    const url = canonicalBitbucketItemUrl(repo, 'pull_request', res.id, res.links?.html?.href);
    if (!url) throw new GithubError('invalid_response', 'Invalid Bitbucket pull request URL');
    const stateUpper = (res.state ?? 'OPEN').toUpperCase();
    const state: 'open' | 'closed' | 'merged' | 'draft' =
      stateUpper === 'MERGED'
        ? 'merged'
        : stateUpper === 'DECLINED' || stateUpper === 'SUPERSEDED'
          ? 'closed'
          : res.draft
            ? 'draft'
            : 'open';
    return {
      kind: 'pull_request',
      repoFullName: repo,
      number: res.id,
      externalUrl: url,
      externalTitle: sanitizeGithubText(res.title, 300) || `PR #${res.id}`,
      externalState: state,
      branchName: sanitizeBranchName(res.source?.branch?.name) ?? fallbackBranch ?? null,
      authorLogin: sanitizeGithubLogin(res.author?.nickname ?? res.author?.username),
      updatedAt: res.updated_on ?? null,
      latestCommitSha: sanitizeCommitSha(res.source?.commit?.hash),
      latestCommitMessage: null,
    };
  }

  return {
    async inspectTokenAndListRepos(token: string, workspace: string): Promise<BitbucketAccountSummary> {
      const cleanWorkspace = workspace.trim();
      if (!BITBUCKET_WORKSPACE_RE.test(cleanWorkspace) || cleanWorkspace === '.' || cleanWorkspace === '..') {
        throw new GithubError('bad_request', 'Invalid Bitbucket workspace slug');
      }
      const res = await callApi(
        'GET',
        `/repositories/${encodeURIComponent(cleanWorkspace)}?pagelen=100&sort=-updated_on`,
        token,
        zBitbucketRepoListApi,
      );
      const repos: BitbucketRepoSummary[] = [];
      for (const item of res.values) {
        const repoFullName = normalizeRepoFullName(item.full_name);
        if (!repoFullName) continue;
        repos.push({
          externalRepoId: cleanBitbucketUuid(item.uuid, repoFullName),
          repoFullName,
          defaultBranch: sanitizeBranchName(item.mainbranch?.name) ?? 'main',
          privateRepo: Boolean(item.is_private),
        });
      }
      return { workspace: cleanWorkspace, repos };
    },

    async getIssueOrPr(
      token: string,
      repoFullName: string,
      kind: 'issue' | 'pull_request',
      externalNumber: number,
    ): Promise<BitbucketExternalItem> {
      if (!Number.isInteger(externalNumber) || externalNumber < 1) {
        throw new GithubError('bad_request', 'Invalid Bitbucket issue or pull request number');
      }
      const { repo, encoded } = encodeRepoPath(repoFullName);
      if (kind === 'issue') {
        const res = await callApi('GET', `/repositories/${encoded}/issues/${externalNumber}`, token, zBitbucketIssueApi);
        return mapIssue(repo, res);
      }
      const res = await callApi('GET', `/repositories/${encoded}/pullrequests/${externalNumber}`, token, zBitbucketPrApi);
      return mapPr(repo, res);
    },

    async findOpenPrForBranch(
      token: string,
      repoFullName: string,
      branchName: string,
    ): Promise<BitbucketExternalItem | null> {
      const { repo, encoded } = encodeRepoPath(repoFullName);
      const cleanBranch = sanitizeBranchName(branchName);
      if (!cleanBranch) return null;
      const query = encodeURIComponent(
        `source.branch.name="${cleanBranch.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" AND state="OPEN"`,
      );
      const res = await callApi('GET', `/repositories/${encoded}/pullrequests?q=${query}&pagelen=1`, token, zBitbucketPrListApi);
      const first = res.values[0];
      return first ? mapPr(repo, first, cleanBranch) : null;
    },

    async listOpenIssues(
      token: string,
      repoFullName: string,
      limit = 20,
    ): Promise<BitbucketExternalItem[]> {
      const capped = Math.min(Math.max(Math.trunc(limit), 1), 30);
      const { repo, encoded } = encodeRepoPath(repoFullName);
      const query = encodeURIComponent('state="new" OR state="open"');
      const res = await callApi(
        'GET',
        `/repositories/${encoded}/issues?q=${query}&sort=-updated_on&pagelen=${capped}`,
        token,
        zBitbucketIssueListApi,
      );
      return res.values.slice(0, capped).map((item) => mapIssue(repo, item));
    },

    async setIssueState(input): Promise<BitbucketExternalItem> {
      if (!Number.isInteger(input.issueNumber) || input.issueNumber < 1) {
        throw new GithubError('bad_request', 'Invalid Bitbucket issue number');
      }
      if (input.state !== 'open' && input.state !== 'closed') {
        throw new GithubError('bad_request', 'Invalid Bitbucket issue state');
      }
      const { repo, encoded } = encodeRepoPath(input.repoFullName);
      const payload = JSON.stringify({ state: input.state === 'closed' ? 'resolved' : 'open' });
      const res = await callApi('PUT', `/repositories/${encoded}/issues/${input.issueNumber}`, input.token, zBitbucketIssueApi, payload);
      return mapIssue(repo, res);
    },

    async createIssue(input): Promise<BitbucketExternalItem> {
      const { repo, encoded } = encodeRepoPath(input.repoFullName);
      const cleanTitle = input.title.trim().slice(0, 255);
      if (!cleanTitle) throw new GithubError('bad_request', 'Bitbucket issue title is empty');
      const payload = JSON.stringify({
        title: cleanTitle,
        ...(input.body?.trim() ? { content: { raw: input.body.trim().slice(0, 4000) } } : {}),
      });
      const res = await callApi('POST', `/repositories/${encoded}/issues`, input.token, zBitbucketIssueApi, payload);
      return mapIssue(repo, res);
    },
  };
}
