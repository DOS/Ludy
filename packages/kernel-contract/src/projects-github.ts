// SPDX-License-Identifier: AGPL-3.0-only
// Shared contracts, validation schemas, and URL/key helpers for Projects GitHub Integration (#5158, ADR-0060).
import { z } from 'zod';
import { zId } from './schemas.ts';

export const GIT_PROVIDERS = ['github', 'gitlab', 'bitbucket'] as const;
export type GitProvider = (typeof GIT_PROVIDERS)[number];
export const zGitProvider = z.enum(GIT_PROVIDERS);

export const GITHUB_PROVIDERS = ['github_app', 'github_pat', 'gitlab_pat', 'bitbucket_token'] as const;
export type GithubProviderId = (typeof GITHUB_PROVIDERS)[number];
export const isGithubProviderId = (provider: string): provider is GithubProviderId =>
  (GITHUB_PROVIDERS as readonly string[]).includes(provider);

export function gitProviderFromConnectionProvider(provider: GithubProviderId): GitProvider {
  if (provider === 'gitlab_pat') return 'gitlab';
  if (provider === 'bitbucket_token') return 'bitbucket';
  return 'github';
}

export const GITHUB_REPOS_PER_PROJECT_MAX = 5;
export const GITHUB_TASK_PREFIX_PATTERN = /^[A-Z][A-Z0-9]{1,7}$/;
export const GITHUB_REPO_FULL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const GIT_REPO_FULL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,100}(\/[A-Za-z0-9_.-]{1,100}){1,10}$/;
export const GIT_COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/;
export const GITHUB_ITEM_URL_PATTERN =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/(issues|pull)\/([1-9][0-9]{0,8})(?:[?#].*)?$/;
export const GITLAB_ITEM_URL_PATTERN =
  /^https:\/\/gitlab\.com\/([A-Za-z0-9_.-]{1,100}(?:\/[A-Za-z0-9_.-]{1,100}){1,10})\/-\/(issues|merge_requests)\/([1-9][0-9]{0,8})(?:[?#].*)?$/;
export const BITBUCKET_ITEM_URL_PATTERN =
  /^https:\/\/bitbucket\.org\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/(issues|pull-requests)\/([1-9][0-9]{0,8})(?:[?#].*)?$/;

export const GITHUB_LINK_KINDS = ['issue', 'pull_request'] as const;
export type GithubLinkKind = (typeof GITHUB_LINK_KINDS)[number];
export const zGithubLinkKind = z.enum(GITHUB_LINK_KINDS);

export const GITHUB_EXTERNAL_STATES = ['open', 'closed', 'merged', 'draft'] as const;
export type GithubExternalState = (typeof GITHUB_EXTERNAL_STATES)[number];
export const zGithubExternalState = z.enum(GITHUB_EXTERNAL_STATES);

export const GITHUB_LINK_SOURCES = ['manual', 'mention', 'branch'] as const;
export type GithubLinkSource = (typeof GITHUB_LINK_SOURCES)[number];
export const zGithubLinkSource = z.enum(GITHUB_LINK_SOURCES);

export const GITHUB_SYNC_STATUSES = ['queued', 'applied', 'skipped', 'deferred', 'failed'] as const;
export type GithubSyncStatus = (typeof GITHUB_SYNC_STATUSES)[number];
export const zGithubSyncStatus = z.enum(GITHUB_SYNC_STATUSES);

export const GITHUB_HOOK_STANDINGS = ['active', 'stopped', 'none'] as const;
export type GithubHookStanding = (typeof GITHUB_HOOK_STANDINGS)[number];
export const zGithubHookStanding = z.enum(GITHUB_HOOK_STANDINGS);

export const GITHUB_REVIEW_STATES = ['pending', 'approved', 'changes_requested', 'commented'] as const;
export type GithubReviewState = (typeof GITHUB_REVIEW_STATES)[number];
export const zGithubReviewState = z.enum(GITHUB_REVIEW_STATES);

export const GITHUB_CI_STATES = ['pending', 'success', 'failure', 'neutral'] as const;
export type GithubCiState = (typeof GITHUB_CI_STATES)[number];
export const zGithubCiState = z.enum(GITHUB_CI_STATES);

export const GITHUB_CI_DETAILS_URL_MAX = 2048;
export const GITHUB_CI_DETAILS_URL_PATTERN = /^https:\/\/github\.com\/[^\s]{1,2029}$/;

const GIT_DETAILS_HOST_BY_PROVIDER: Readonly<Record<GitProvider, string>> = {
  github: 'github.com',
  gitlab: 'gitlab.com',
  bitbucket: 'bitbucket.org',
};

export function isValidGitDetailsUrl(
  rawUrl: string | null | undefined,
  provider: GitProvider,
): rawUrl is string {
  if (!rawUrl || rawUrl.length > GITHUB_CI_DETAILS_URL_MAX || /\s/.test(rawUrl)) return false;
  for (let i = 0; i < rawUrl.length; i += 1) {
    const code = rawUrl.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  const expectedHost = GIT_DETAILS_HOST_BY_PROVIDER[provider];
  if (!rawUrl.startsWith(`https://${expectedHost}/`)) return false;
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname !== expectedHost ||
      parsed.port !== '' ||
      parsed.username ||
      parsed.password
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isValidGithubDetailsUrl(rawUrl: string | null | undefined): rawUrl is string {
  return isValidGitDetailsUrl(rawUrl, 'github');
}

const BRANCH_ISSUE_TYPE_PREFIX: Readonly<Record<string, 'feat' | 'fix' | 'chore'>> = {
  bug: 'fix',
  feature: 'feat',
  improvement: 'feat',
  task: 'chore',
};

function trimEdgeDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '-') start += 1;
  while (end > start && value[end - 1] === '-') end -= 1;
  return value.slice(start, end);
}

export function buildProjectGitBranchName(input: {
  readonly issueType?: string | null | undefined;
  readonly taskKey?: string | null | undefined;
  readonly taskId?: string | null | undefined;
  readonly title: string;
}): string {
  const prefix = (input.issueType ? BRANCH_ISSUE_TYPE_PREFIX[input.issueType] : undefined) ?? 'chore';
  const collapsed = input.title
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-');
  const asciiTitle = trimEdgeDashes(trimEdgeDashes(collapsed).slice(0, 48));
  const slug = asciiTitle || 'task';
  const cleanKey = input.taskKey?.trim().toUpperCase().replace(/[^A-Z0-9-]+/g, '') ?? '';
  if (cleanKey) {
    return `${prefix}/${cleanKey}-${slug}`;
  }
  const shortId = input.taskId?.trim().toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 8) ?? '';
  if (shortId) {
    return `${prefix}/${shortId}-${slug}`;
  }
  return `${prefix}/${slug}`;
}

export function formatProjectTaskKey(
  prefix: string | null | undefined,
  taskNumber: number | null | undefined,
): string | null {
  if (!prefix || typeof taskNumber !== 'number' || !Number.isInteger(taskNumber) || taskNumber <= 0) {
    return null;
  }
  return `${prefix}-${taskNumber}`;
}

export interface ParsedGithubItemUrl {
  readonly repoFullName: string;
  readonly kind: GithubLinkKind;
  readonly externalNumber: number;
  readonly canonicalUrl: string;
}

export function parseGithubItemUrl(rawUrl: string): ParsedGithubItemUrl | null {
  const match = GITHUB_ITEM_URL_PATTERN.exec(rawUrl.trim());
  if (!match) return null;
  const owner = match[1] ?? '';
  const repo = match[2] ?? '';
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  const segment = match[3] === 'issues' ? 'issues' : 'pull';
  const kind: GithubLinkKind = segment === 'issues' ? 'issue' : 'pull_request';
  const externalNumber = Number(match[4]);
  if (!Number.isInteger(externalNumber) || externalNumber < 1) return null;
  const repoFullName = `${owner}/${repo}`;
  return {
    repoFullName,
    kind,
    externalNumber,
    canonicalUrl: `https://github.com/${repoFullName}/${segment}/${externalNumber}`,
  };
}

export interface ParsedGitItemUrl extends ParsedGithubItemUrl {
  readonly provider: GitProvider;
}

export function parseGitItemUrl(rawUrl: string): ParsedGitItemUrl | null {
  const trimmed = rawUrl.trim();
  const gh = parseGithubItemUrl(trimmed);
  if (gh) return { ...gh, provider: 'github' };

  const gl = GITLAB_ITEM_URL_PATTERN.exec(trimmed);
  if (gl) {
    const repoFullName = gl[1] ?? '';
    const segments = repoFullName.split('/');
    if (repoFullName.length <= 255 && !segments.some((s) => s === '.' || s === '..')) {
      const segment = gl[2] === 'issues' ? 'issues' : 'merge_requests';
      const kind: GithubLinkKind = segment === 'issues' ? 'issue' : 'pull_request';
      const externalNumber = Number(gl[3]);
      if (Number.isInteger(externalNumber) && externalNumber >= 1) {
        return {
          provider: 'gitlab',
          repoFullName,
          kind,
          externalNumber,
          canonicalUrl: `https://gitlab.com/${repoFullName}/-/${segment}/${externalNumber}`,
        };
      }
    }
  }

  const bb = BITBUCKET_ITEM_URL_PATTERN.exec(trimmed);
  if (bb) {
    const owner = bb[1] ?? '';
    const repo = bb[2] ?? '';
    if (owner !== '.' && owner !== '..' && repo !== '.' && repo !== '..') {
      const segment = bb[3] === 'issues' ? 'issues' : 'pull-requests';
      const kind: GithubLinkKind = segment === 'issues' ? 'issue' : 'pull_request';
      const externalNumber = Number(bb[4]);
      if (Number.isInteger(externalNumber) && externalNumber >= 1) {
        const repoFullName = `${owner}/${repo}`;
        return {
          provider: 'bitbucket',
          repoFullName,
          kind,
          externalNumber,
          canonicalUrl: `https://bitbucket.org/${repoFullName}/${segment}/${externalNumber}`,
        };
      }
    }
  }
  return null;
}

export const isValidGitItemUrl = (rawUrl: string): boolean => parseGitItemUrl(rawUrl) !== null;

export const zGithubAvailableRepo = z.object({
  provider: zGitProvider.optional(),
  githubRepoId: z.string().min(1).max(128),
  externalRepoId: z.string().min(1).max(128).optional(),
  repoFullName: z.string().regex(GIT_REPO_FULL_NAME_PATTERN).max(255),
  defaultBranch: z.string().min(1).max(200),
  privateRepo: z.boolean(),
});
export type GithubAvailableRepo = z.infer<typeof zGithubAvailableRepo>;

export const zGithubProjectRepoView = z.object({
  id: zId,
  provider: zGitProvider,
  githubRepoId: z.string(),
  externalRepoId: z.string(),
  repoFullName: z.string().regex(GIT_REPO_FULL_NAME_PATTERN).max(255),
  defaultBranch: z.string(),
  webhookConfigured: z.boolean(),
  lastEventAt: z.string().nullable(),
  createdAt: z.string(),
});
export type GithubProjectRepoView = z.infer<typeof zGithubProjectRepoView>;

export const zGithubProjectBindingView = z.object({
  id: zId,
  projectId: zId,
  channelConnectionId: zId,
  provider: z.enum(GITHUB_PROVIDERS),
  gitProvider: zGitProvider,
  connectionDisplayName: z.string(),
  connectionStatus: z.string(),
  externalAccountId: z.string().nullable(),
  githubEnabled: z.boolean(),
  taskKeyPrefix: z.string().nullable(),
  nextTaskNumber: z.number().int().positive(),
  autoSyncInbound: z.boolean(),
  autoLinkMentions: z.boolean(),
  autoLinkBranch: z.boolean(),
  inboundInProgressOnPr: z.boolean(),
  inboundDoneOnMerge: z.boolean(),
  inboundReopenOnIssueReopened: z.boolean(),
  outboundCloseIssueOnDone: z.boolean(),
  inboundColInProgress: zId.nullable(),
  inboundColInReview: zId.nullable(),
  inboundColDone: zId.nullable(),
  pausedReason: z.string().nullable(),
  pausedAt: z.string().nullable(),
  hookStanding: zGithubHookStanding,
  hookLastSeenAt: z.string().nullable(),
  repos: z.array(zGithubProjectRepoView),
  updatedAt: z.string(),
});
export type GithubProjectBindingView = z.infer<typeof zGithubProjectBindingView>;

export const zGithubBindingGetInput = z.strictObject({
  projectId: zId,
});

export const zGithubBindingGetResult = z.object({
  brokerConfigured: z.boolean(),
  appConfigured: z.boolean(),
  appSlug: z.string().nullable(),
  binding: zGithubProjectBindingView.nullable(),
});
export type GithubBindingGetResult = z.infer<typeof zGithubBindingGetResult>;

export const zGithubBindingSaveInput = z.strictObject({
  projectId: zId,
  channelConnectionId: zId,
  githubEnabled: z.boolean(),
  taskKeyPrefix: z.string().regex(GITHUB_TASK_PREFIX_PATTERN).nullable().optional(),
  backfillTaskNumbers: z.boolean().optional(),
  autoSyncInbound: z.boolean().optional(),
  autoLinkMentions: z.boolean().optional(),
  autoLinkBranch: z.boolean().optional(),
  inboundInProgressOnPr: z.boolean().optional(),
  inboundDoneOnMerge: z.boolean().optional(),
  inboundReopenOnIssueReopened: z.boolean().optional(),
  outboundCloseIssueOnDone: z.boolean().optional(),
  inboundColInProgress: zId.nullable().optional(),
  inboundColInReview: zId.nullable().optional(),
  inboundColDone: zId.nullable().optional(),
  // Binds one repository in the same transaction (#14106): picking an org account and its repository is one step that cannot half happen.
  repo: z
    .strictObject({
      externalRepoId: z.string().trim().min(1).max(128),
      repoFullName: z.string().regex(GIT_REPO_FULL_NAME_PATTERN).max(255),
      defaultBranch: z.string().trim().min(1).max(200),
    })
    .optional(),
});
export type GithubBindingSaveInput = z.infer<typeof zGithubBindingSaveInput>;

export const zGithubBindingSaveResult = z.object({
  binding: zGithubProjectBindingView,
  backfilledCount: z.number().int().nonnegative(),
});
export type GithubBindingSaveResult = z.infer<typeof zGithubBindingSaveResult>;

export const zGithubRepoBindInput = z.strictObject({
  projectId: zId,
  githubRepoId: z.string().regex(/^[1-9][0-9]{0,19}$/).optional(),
  externalRepoId: z.string().trim().min(1).max(128).optional(),
  repoFullName: z.string().regex(GIT_REPO_FULL_NAME_PATTERN).max(255),
  defaultBranch: z.string().trim().min(1).max(200).optional(),
  webhookConfigured: z.boolean().optional(),
});
export type GithubRepoBindInput = z.infer<typeof zGithubRepoBindInput>;

export const zGithubRepoUnbindInput = z.strictObject({
  projectId: zId,
  repoId: zId,
});
export type GithubRepoUnbindInput = z.infer<typeof zGithubRepoUnbindInput>;

export const zGithubHookSetInput = z.strictObject({
  connectionId: zId,
  hookKeySha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type GithubHookSetInput = z.infer<typeof zGithubHookSetInput>;

export const zGithubHookSetResult = z.object({
  hookId: zId,
  created: z.boolean(),
  generation: z.number().int().positive(),
});
export type GithubHookSetResult = z.infer<typeof zGithubHookSetResult>;

export const zGithubHookStatusInput = z.strictObject({
  connectionId: zId,
});

export const zGithubHookStatusResult = z.object({
  hookId: zId.nullable(),
  configured: z.boolean(),
  standing: zGithubHookStanding,
  lastSeenAt: z.string().nullable(),
  stoppedAt: z.string().nullable(),
  rotatedAt: z.string().nullable(),
});
export type GithubHookStatusResult = z.infer<typeof zGithubHookStatusResult>;

export const zGithubTaskLinkView = z.object({
  id: zId,
  projectId: zId,
  taskId: zId,
  provider: zGitProvider,
  repoFullName: z.string(),
  kind: zGithubLinkKind,
  externalNumber: z.number().int().positive(),
  externalUrl: z.string(),
  externalTitle: z.string(),
  externalState: zGithubExternalState,
  branchName: z.string().nullable(),
  authorLogin: z.string().nullable(),
  linkSource: zGithubLinkSource,
  closesTask: z.boolean(),
  hydrating: z.boolean(),
  tainted: z.literal(true),
  lastOutboundState: z.enum(['open', 'closed']).nullable(),
  lastOutboundAt: z.string().nullable(),
  reviewState: zGithubReviewState.nullable(),
  ciState: zGithubCiState.nullable(),
  ciDetailsUrl: z.string().nullable(),
  lastCheckAt: z.string().nullable(),
  latestCommitSha: z.string().nullable(),
  latestCommitMessage: z.string().nullable(),
  lastSyncedAt: z.string(),
  createdAt: z.string(),
});
export type GithubTaskLinkView = z.infer<typeof zGithubTaskLinkView>;

export const zGithubTaskLinksQueryInput = z.strictObject({
  projectId: zId,
  taskId: zId,
});

export const zGithubTaskLinksQueryResult = z.object({
  githubEnabled: z.boolean(),
  taskKey: z.string().nullable(),
  links: z.array(zGithubTaskLinkView),
});
export type GithubTaskLinksQueryResult = z.infer<typeof zGithubTaskLinksQueryResult>;

export const zGithubTaskLinkAddInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  provider: zGitProvider.optional(),
  repoFullName: z.string().regex(GIT_REPO_FULL_NAME_PATTERN).max(255),
  kind: zGithubLinkKind,
  externalNumber: z.number().int().positive(),
  externalUrl: z.string().max(500).refine(isValidGitItemUrl, 'Invalid git item URL'),
  externalTitle: z.string().trim().min(1).max(300),
  externalState: zGithubExternalState,
  branchName: z.string().trim().min(1).max(255).nullable().optional(),
  authorLogin: z.string().trim().min(1).max(120).nullable().optional(),
  linkSource: zGithubLinkSource.optional(),
  closesTask: z.boolean().optional(),
  hydrating: z.boolean().optional(),
});
export type GithubTaskLinkAddInput = z.infer<typeof zGithubTaskLinkAddInput>;

export const zGithubTaskLinkRemoveInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  linkId: zId,
});

export const zGithubSyncLogQueryInput = z.strictObject({
  projectId: zId,
  limit: z.number().int().min(1).max(100).optional(),
});

export const zGithubSyncLogEntry = z.object({
  id: zId,
  direction: z.enum(['inbound', 'outbound']),
  deliveryId: z.string(),
  eventType: z.string(),
  repoFullName: z.string().nullable(),
  externalNumber: z.number().int().positive().nullable(),
  taskId: zId.nullable(),
  status: zGithubSyncStatus,
  errorCode: z.string().nullable(),
  summary: z.string().nullable(),
  receivedAt: z.string(),
  processedAt: z.string().nullable(),
});
export type GithubSyncLogEntry = z.infer<typeof zGithubSyncLogEntry>;

export const zGithubSyncLogQueryResult = z.object({
  entries: z.array(zGithubSyncLogEntry),
});
export type GithubSyncLogQueryResult = z.infer<typeof zGithubSyncLogQueryResult>;

export const zGithubMatchedTaskInput = z.strictObject({
  taskId: zId.optional(),
  taskNumber: z.number().int().positive().optional(),
  linkSource: zGithubLinkSource,
  closesTask: z.boolean(),
});

export const zGithubApplyInboundEventInput = z
  .strictObject({
    projectId: zId,
    provider: zGitProvider.optional(),
    githubRepoId: z.string().regex(/^[1-9][0-9]{0,19}$/).nullable().optional(),
    externalRepoId: z.string().trim().min(1).max(128).nullable().optional(),
    repoFullName: z.string().regex(GIT_REPO_FULL_NAME_PATTERN).max(255),
    eventKind: z.enum(['issue', 'pull_request', 'pull_request_review', 'check_suite', 'push']),
    action: z.string().min(1).max(40),
    replaceLinkId: zId.optional(),
    externalNumber: z.number().int().positive().optional(),
    externalUrl: z.string().max(500).refine(isValidGitItemUrl, 'Invalid git item URL').optional(),
    externalTitle: z.string().trim().min(1).max(300).optional(),
    externalState: zGithubExternalState.optional(),
    branchName: z.string().trim().min(1).max(255).nullable().optional(),
    authorLogin: z.string().trim().min(1).max(120).nullable().optional(),
    merged: z.boolean().optional(),
    draft: z.boolean().optional(),
    remoteUpdatedAt: z.string().max(64).nullable().optional(),
    latestCommitSha: z.string().regex(GIT_COMMIT_SHA_PATTERN).nullable().optional(),
    latestCommitMessage: z.string().trim().min(1).max(200).nullable().optional(),
    reviewState: zGithubReviewState.optional(),
    ciState: zGithubCiState.optional(),
    ciDetailsUrl: z.string().max(GITHUB_CI_DETAILS_URL_MAX).nullable().optional(),
    checkAt: z.string().max(64).nullable().optional(),
    pullRequestNumbers: z.array(z.number().int().positive()).max(30).optional(),
    headBranch: z.string().trim().min(1).max(255).nullable().optional(),
    matches: z.array(zGithubMatchedTaskInput).max(50),
  })
  .refine(
    (val) =>
      val.ciDetailsUrl === undefined ||
      val.ciDetailsUrl === null ||
      isValidGitDetailsUrl(val.ciDetailsUrl, val.provider ?? 'github'),
    {
      path: ['ciDetailsUrl'],
      message: 'ciDetailsUrl must be a valid provider-aligned https URL',
    },
  );
export type GithubApplyInboundEventInput = z.infer<typeof zGithubApplyInboundEventInput>;

export const zGithubLinkPrepareInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  repoFullName: z.string().regex(GIT_REPO_FULL_NAME_PATTERN).max(255),
});
export type GithubLinkPrepareInput = z.infer<typeof zGithubLinkPrepareInput>;

export interface GithubLinkPrepareResult {
  provider: GithubProviderId;
  gitProvider: GitProvider;
  externalAccountId: string;
  repoFullName: string;
}

export const zGithubApplyInboundEventResult = z.object({
  linkedTaskIds: z.array(zId),
  transitionedTaskIds: z.array(zId),
  deferredTaskIds: z.array(zId),
  status: z.enum(['applied', 'skipped', 'deferred']),
});
export type GithubApplyInboundEventResult = z.infer<typeof zGithubApplyInboundEventResult>;

// RPC edge schemas (apps/kernel/src/rpc.ts): accept plaintext PAT / webhookSecret / installationId at edge only.
export const zGithubConnectPatRpcInput = z.strictObject({
  projectId: zId,
  accessToken: z.string().trim().min(10).max(500),
  webhookSecret: z.string().trim().min(8).max(500),
  displayName: z.string().trim().min(1).max(200).optional(),
  taskKeyPrefix: z.string().regex(GITHUB_TASK_PREFIX_PATTERN).nullable().optional(),
  backfillTaskNumbers: z.boolean().optional(),
  idempotencyKey: zId,
});

export const zGithubConnectPatRpcResult = z.object({
  connectionId: zId,
  binding: zGithubProjectBindingView,
  webhookUrl: z.string(),
  availableRepos: z.array(zGithubAvailableRepo),
  backfilledCount: z.number().int().nonnegative(),
});

export const zGitlabConnectRpcInput = z.strictObject({
  projectId: zId,
  accessToken: z.string().trim().min(10).max(500),
  webhookSecret: z.string().trim().min(8).max(500),
  displayName: z.string().trim().min(1).max(200).optional(),
  taskKeyPrefix: z.string().regex(GITHUB_TASK_PREFIX_PATTERN).nullable().optional(),
  backfillTaskNumbers: z.boolean().optional(),
  idempotencyKey: zId,
});
export type GitlabConnectRpcInput = z.infer<typeof zGitlabConnectRpcInput>;

export const zBitbucketConnectRpcInput = z.strictObject({
  projectId: zId,
  workspace: z.string().trim().regex(/^[A-Za-z0-9_.-]{1,100}$/),
  accessToken: z.string().trim().min(10).max(500),
  webhookSecret: z.string().trim().min(8).max(500),
  displayName: z.string().trim().min(1).max(200).optional(),
  taskKeyPrefix: z.string().regex(GITHUB_TASK_PREFIX_PATTERN).nullable().optional(),
  backfillTaskNumbers: z.boolean().optional(),
  idempotencyKey: zId,
});
export type BitbucketConnectRpcInput = z.infer<typeof zBitbucketConnectRpcInput>;

export const zGithubAppOAuthStartRpcInput = z.strictObject({
  projectId: zId,
});
export type GithubAppOAuthStartRpcInput = z.infer<typeof zGithubAppOAuthStartRpcInput>;

export const zGithubAppOAuthStartRpcResult = z.object({
  authorizeUrl: z.string().url(),
  state: z.string(),
  expiresAt: z.string(),
});
export type GithubAppOAuthStartRpcResult = z.infer<typeof zGithubAppOAuthStartRpcResult>;

export const zGithubConnectAppRpcInput = z.strictObject({
  projectId: zId,
  state: z.string().trim().min(16).max(200),
  code: z.string().trim().min(1).max(512),
  installationId: z.string().regex(/^[1-9][0-9]{0,19}$/).optional(),
  taskKeyPrefix: z.string().regex(GITHUB_TASK_PREFIX_PATTERN).nullable().optional(),
  backfillTaskNumbers: z.boolean().optional(),
  idempotencyKey: zId,
});
export type GithubConnectAppRpcInput = z.infer<typeof zGithubConnectAppRpcInput>;

export const zGithubInstallationSyncInput = z.strictObject({
  channelConnectionId: zId,
  action: z.enum(['suspend', 'unsuspend', 'deleted', 'repositories_removed']),
  removedRepoIds: z.array(z.string().regex(/^[1-9][0-9]{0,19}$/)).max(200).optional(),
});
export type GithubInstallationSyncInput = z.infer<typeof zGithubInstallationSyncInput>;

export const zGithubInstallationSyncResult = z.object({
  updatedBindings: z.number().int().nonnegative(),
  deletedRepos: z.number().int().nonnegative(),
});
export type GithubInstallationSyncResult = z.infer<typeof zGithubInstallationSyncResult>;

export const zGithubConnectAppRpcResult = z.object({
  connectionId: zId,
  binding: zGithubProjectBindingView,
  availableRepos: z.array(zGithubAvailableRepo),
  backfilledCount: z.number().int().nonnegative(),
});

export const zGithubRotatePatHookRpcInput = z.strictObject({
  projectId: zId,
  webhookSecret: z.string().trim().min(8).max(500).optional(),
  idempotencyKey: zId.optional(),
});

export const zGithubRotatePatHookRpcResult = z.object({
  hookId: zId,
  webhookUrl: z.string(),
  standing: zGithubHookStanding,
});

export const zGithubListAvailableReposRpcInput = z.strictObject({
  projectId: zId,
  accessToken: z.string().trim().min(10).max(500).optional(),
});

export const zGithubListAvailableReposRpcResult = z.object({
  repos: z.array(zGithubAvailableRepo),
});

// Organization-level Git accounts (#14106): one GitHub App installation, or one GitHub, GitLab or Bitbucket token, connected in
// Settings -> Integrations and shared by every project of the org.
// A connection made from a project's own form carries `<account>:<projectId>` as its external account id and belongs to that
// project alone; an organization account carries the bare account, workspace or installation id, which never holds a colon.
export const isOrgGitAccount = (externalAccountId: string | null): boolean =>
  externalAccountId !== null && externalAccountId.length > 0 && !externalAccountId.includes(':');

// The project a connection made from its own form belongs to, or null for an org account.
export const gitAccountProjectId = (externalAccountId: string): string | null =>
  isOrgGitAccount(externalAccountId) ? null : (externalAccountId.split(':').at(-1) ?? null);

export const isProjectOwnedGitAccount = (externalAccountId: string | null, projectId: string): boolean =>
  externalAccountId !== null && externalAccountId.toLowerCase().endsWith(`:${projectId.toLowerCase()}`);

export const zGitAccountsListInput = z.strictObject({});

export const zGitAccountView = z.object({
  id: zId,
  provider: z.enum(GITHUB_PROVIDERS),
  gitProvider: zGitProvider,
  displayName: z.string(),
  status: z.string(),
  // False for a connection made from one project's own form: listed so it can be seen and closed, never offered to other projects.
  orgWide: z.boolean(),
  projectCount: z.number().int().nonnegative(),
  // Null for a GitHub App installation, which has no webhook address of its own.
  hookStanding: zGithubHookStanding.nullable(),
  // The project a project-only connection belongs to; null for an org account, or for a project the caller cannot open.
  projectName: z.string().nullable(),
  connectedAt: z.string(),
});
export type GitAccountView = z.infer<typeof zGitAccountView>;

export const zGitAccountsListResult = z.object({
  brokerConfigured: z.boolean(),
  appConfigured: z.boolean(),
  appSlug: z.string().nullable(),
  accounts: z.array(zGitAccountView),
});
export type GitAccountsListResult = z.infer<typeof zGitAccountsListResult>;

export const zGitAccountSourceInput = z.strictObject({ connectionId: zId });

// Server-side only: what the API needs to list an account's repositories. Never holds a token.
export interface GitAccountSource {
  readonly connectionId: string;
  readonly provider: GithubProviderId;
  readonly externalAccountId: string;
  readonly repos: readonly GithubAvailableRepo[];
}

// No idempotency key: a token is sealed with fresh randomness, so a replay could never match, and connecting the same account again
// lands on the same connection.
export const zGitAccountConnectRpcInput = z
  .strictObject({
    provider: zGitProvider,
    accessToken: z.string().trim().min(10).max(500),
    webhookSecret: z.string().trim().min(8).max(500),
    workspace: z.string().trim().regex(/^[A-Za-z0-9_.-]{1,100}$/).optional(),
    displayName: z.string().trim().min(1).max(200).optional(),
  })
  .refine((v) => (v.provider === 'bitbucket') === (v.workspace !== undefined), {
    path: ['workspace'],
    message: 'workspace is required for bitbucket and only allowed there',
  });
export type GitAccountConnectRpcInput = z.infer<typeof zGitAccountConnectRpcInput>;

export const zGitAccountConnectRpcResult = z.object({
  connectionId: zId,
  // Shown once. Null when the account was already connected and its webhook address keeps working.
  webhookUrl: z.string().nullable(),
  repoCount: z.number().int().nonnegative(),
  reconnected: z.boolean(),
});
export type GitAccountConnectRpcResult = z.infer<typeof zGitAccountConnectRpcResult>;

export const zGitAccountRotateHookRpcInput = z.strictObject({ connectionId: zId });
export const zGitAccountRotateHookRpcResult = z.object({ webhookUrl: z.string() });

export const zGitAccountAppOAuthStartRpcInput = z.strictObject({});

export const zGitAccountConnectAppRpcInput = z.strictObject({
  state: z.string().trim().min(16).max(200),
  code: z.string().trim().min(1).max(512),
  installationId: z.string().regex(/^[1-9][0-9]{0,19}$/).optional(),
});
export const zGitAccountConnectAppRpcResult = z.object({
  connectionId: zId,
  displayName: z.string(),
});

export const zGitAccountReposRpcInput = z.strictObject({ connectionId: zId });

// The repositories a token reaches are its real scope, so they are kept as the connection's `scopes`: one compact JSON tuple
// [id, full name, default branch, private] each, names only. The API can seal a token but never open one (ADR-0025), and this
// is what lets a project pick a repository later without the token being pasted again.
const GIT_REPO_SCOPE_MAX_LENGTH = 200;
const GIT_REPO_SCOPES_MAX = 100;

export function encodeGitRepoScopes(
  repos: ReadonlyArray<Pick<GithubAvailableRepo, 'repoFullName' | 'defaultBranch' | 'privateRepo'> & { readonly id: string }>,
): string[] {
  return repos
    .map((r) => JSON.stringify([r.id, r.repoFullName, r.defaultBranch, r.privateRepo ? 1 : 0]))
    .filter((scope) => scope.length <= GIT_REPO_SCOPE_MAX_LENGTH)
    .slice(0, GIT_REPO_SCOPES_MAX);
}

export function decodeGitRepoScopes(provider: GitProvider, scopes: readonly string[]): GithubAvailableRepo[] {
  const repos: GithubAvailableRepo[] = [];
  for (const scope of scopes) {
    let tuple: unknown;
    try {
      tuple = JSON.parse(scope);
    } catch {
      continue;
    }
    if (!Array.isArray(tuple)) continue;
    const parsed = zGithubAvailableRepo.safeParse({
      provider,
      githubRepoId: tuple[0],
      externalRepoId: tuple[0],
      repoFullName: tuple[1],
      defaultBranch: tuple[2],
      privateRepo: tuple[3] === 1,
    });
    if (parsed.success) repos.push(parsed.data);
  }
  return repos;
}

export const zGithubTaskLinkAddRpcInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  url: z.string().trim().min(12).max(500),
  idempotencyKey: zId,
});

export const zGithubTaskLinkAddRpcResult = z.object({
  link: zGithubTaskLinkView,
});

// Outbound enqueue and worker runtime context query/recording schemas (#5159 Slice 2).
export const zGithubOutboundEnqueueInput = z.strictObject({
  taskId: zId,
  previousStatus: z.string().trim().min(1).max(40),
  nextStatus: z.string().trim().min(1).max(40),
});

export const zGithubOutboundContextQueryInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  linkId: zId,
});
export type GithubOutboundContextQueryInput = z.infer<typeof zGithubOutboundContextQueryInput>;

export interface GithubOutboundContextResult {
  projectArchived: boolean;
  taskStatus: string | null;
  binding: GithubProjectBindingView | null;
  repoBound: boolean;
  link: GithubTaskLinkView | null;
}

export const zGithubRecordOutboundInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  linkId: zId,
  externalState: z.enum(['open', 'closed']),
  externalTitle: z.string().trim().min(1).max(300).optional(),
  remoteUpdatedAt: z.string().trim().min(10).max(64).nullable().optional(),
});
export type GithubRecordOutboundInput = z.infer<typeof zGithubRecordOutboundInput>;

export const zGithubRecordOutboundResult = z.object({
  updated: z.boolean(),
  link: zGithubTaskLinkView.nullable(),
});
export type GithubRecordOutboundResult = z.infer<typeof zGithubRecordOutboundResult>;

// Metered Vy AI coworker schemas for GitHub integration (#5159 Slice 2, ADR-0060 D6).
export const GITHUB_AI_STATES = ['used', 'off', 'paused', 'budget', 'busy', 'refused', 'empty', 'failed'] as const;
export type GithubAiState = (typeof GITHUB_AI_STATES)[number];
export const zGithubAiState = z.enum(GITHUB_AI_STATES);

export const zGithubPrSummaryRpcInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  language: z.enum(['vi', 'en']).optional(),
});
export type GithubPrSummaryRpcInput = z.infer<typeof zGithubPrSummaryRpcInput>;

export const zGithubPrSummaryRpcResult = z.object({
  ai: zGithubAiState,
  summary: z.string().nullable(),
  fallbackSummary: z.string().nullable(),
  linkCount: z.number().int().nonnegative(),
  tainted: z.literal(true),
});
export type GithubPrSummaryRpcResult = z.infer<typeof zGithubPrSummaryRpcResult>;

export const zGithubIssueMatchCandidate = z.object({
  candidateId: z.string().min(1).max(200),
  provider: zGitProvider.optional(),
  repoFullName: z.string(),
  externalNumber: z.number().int().positive(),
  externalUrl: z.string(),
  externalTitle: z.string(),
  authorLogin: z.string().nullable(),
  updatedAt: z.string().nullable(),
  reason: z.string().nullable(),
  tainted: z.literal(true),
  deterministic: z.boolean(),
});
export type GithubIssueMatchCandidate = z.infer<typeof zGithubIssueMatchCandidate>;

export const zGithubIssueMatchRpcInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  language: z.enum(['vi', 'en']).optional(),
});
export type GithubIssueMatchRpcInput = z.infer<typeof zGithubIssueMatchRpcInput>;

export const zGithubIssueMatchRpcResult = z.object({
  ai: zGithubAiState,
  provider: zGitProvider.optional(),
  candidates: z.array(zGithubIssueMatchCandidate),
  inspectedCount: z.number().int().nonnegative(),
  cachedOnly: z.boolean(),
});
export type GithubIssueMatchRpcResult = z.infer<typeof zGithubIssueMatchRpcResult>;

// Explicit human-confirmed outbound GitHub issue creation (ADR-0065 D3, #6488).
export const zGithubCreateIssueInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  repoFullName: z.string().regex(GIT_REPO_FULL_NAME_PATTERN).max(255).optional(),
  includeDescription: z.boolean().optional(),
  confirmed: z.literal(true),
});
export type GithubCreateIssueInput = z.infer<typeof zGithubCreateIssueInput>;

export const zGithubCreateIssueRpcInput = zGithubCreateIssueInput.extend({
  idempotencyKey: zId,
});
export type GithubCreateIssueRpcInput = z.infer<typeof zGithubCreateIssueRpcInput>;

export const zGithubCreateIssueResult = z.object({
  queued: z.boolean(),
  alreadyLinked: z.boolean(),
  existingLink: zGithubTaskLinkView.nullable(),
  repoFullName: z.string(),
  title: z.string(),
});
export type GithubCreateIssueResult = z.infer<typeof zGithubCreateIssueResult>;

export const zGithubCreateIssueContextQueryInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  repoId: zId,
});
export type GithubCreateIssueContextQueryInput = z.infer<typeof zGithubCreateIssueContextQueryInput>;

export interface GithubCreateIssueContextResult {
  projectArchived: boolean;
  taskStatus: string | null;
  taskTitle: string | null;
  taskDescription: string | null;
  taskKey: string | null;
  binding: GithubProjectBindingView | null;
  repoFullName: string | null;
  existingIssueLink: GithubTaskLinkView | null;
}

export const zGithubRecordCreatedIssueInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  provider: zGitProvider.optional(),
  repoFullName: z.string().regex(GIT_REPO_FULL_NAME_PATTERN).max(255),
  externalNumber: z.number().int().positive(),
  externalUrl: z.string().max(500).refine(isValidGitItemUrl, 'Invalid git item URL'),
  externalTitle: z.string().trim().min(1).max(300),
  authorLogin: z.string().trim().min(1).max(120).nullable().optional(),
  remoteUpdatedAt: z.string().trim().min(10).max(64).nullable().optional(),
});
export type GithubRecordCreatedIssueInput = z.infer<typeof zGithubRecordCreatedIssueInput>;

export const zGithubRecordCreatedIssueResult = z.object({
  created: z.boolean(),
  link: zGithubTaskLinkView,
});
export type GithubRecordCreatedIssueResult = z.infer<typeof zGithubRecordCreatedIssueResult>;
