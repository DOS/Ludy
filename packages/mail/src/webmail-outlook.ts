// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Microsoft 365 / Outlook Graph OAuth 2.0 PKCE connector (#13414, ADR-0071).
// All outbound calls go strictly through @ludy/kernel-runtime guardedRequest on official Microsoft hosts.
import { DomainError, EgressError, guardedRequest, type EgressOptions } from '@ludy/kernel-runtime';
import {
  assertAllowedOAuthMailboxUrl,
  extractBareEmail,
  providerOAuthJsonRequest,
  type MailboxRequestFn,
} from './mailbox-oauth.ts';
import { detachOutboundFiles, type DetachedOutboundFile } from './webmail-rfc5322.ts';
import {
  zWebmailOAuthSecret,
  type WebmailFlagUpdate,
  type WebmailFolderKind,
  type WebmailFolderSummary,
  type WebmailOAuthAuthorizeArgs,
  type WebmailOAuthExchangeResult,
  type WebmailOAuthSecret,
  type WebmailRevokeResult,
  type WebmailSentLookupResult,
  type WebmailSyncBatchResult,
  type WebmailSyncedRawMessage,
  type WebmailWritebackMovedMessage,
  type WebmailWritebackRequest,
  type WebmailWritebackResult,
} from './webmail-types.ts';

export const LUDY_MAIL_OUTLOOK_SCOPES = [
  'offline_access',
  'openid',
  'profile',
  'email',
  'User.Read',
  'Mail.ReadWrite',
  'Mail.Send',
] as const;

const TENANT_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;

const OUTLOOK_WELL_KNOWN_FOLDERS = [
  'inbox',
  'sentitems',
  'drafts',
  'archive',
  'junkemail',
  'deleteditems',
  'outbox',
  'conversationhistory',
  'syncissues',
] as const;

// Folders whose content is not received mail of the user: never read, and neither is any folder inside them.
const OUTLOOK_SKIPPED_TREES: ReadonlySet<string> = new Set(['outbox', 'conversationhistory', 'syncissues']);
const OUTLOOK_SKIPPED_SUBTREE_KINDS: ReadonlySet<WebmailFolderKind> = new Set(['drafts', 'spam', 'trash']);

// Microsoft Graph allows an app four requests at a time on one mailbox.
const WELL_KNOWN_LOOKUP_CONCURRENCY = 3;

const MAX_CURSOR_BYTES = 65_536;
// Matches ludy_mail.folder folder_delta_link_ck so a single oversized link never fails mail.sync.apply.
const MAX_FOLDER_DELTA_LINK_CHARS = 8_192;
// The user's own folders take turns, so a mailbox with many of them never makes one pass too long.
const MAX_CUSTOM_FOLDERS_PER_PASS = 10;
// A folder with no saved link starts only while the cursor is under this, which leaves room for a page of pending items
// of a system folder and one of a user folder.
const MAX_CURSOR_BYTES_TO_START_FOLDER = 28_000;
const SYSTEM_FOLDER_PAGE_SIZE = 50;
const USER_FOLDER_PAGE_SIZE = 20;
// A message of a user folder that keeps failing (5 minutes between passes) is given up after about an hour.
const MAX_USER_MESSAGE_ATTEMPTS = 12;

// Microsoft Graph refuses a request over 4 MB. This is the base64 body, with room left for the rest of the request.
const MAX_MIME_REQUEST_BYTES = 3_500_000;
// From this size on, Graph takes a file only through an upload session.
const MIN_UPLOAD_SESSION_BYTES = 3 * 1024 * 1024;
// Graph asks for less than 4 MB per upload request; a multiple of 320 KiB, as its other upload sessions want.
const UPLOAD_CHUNK_BYTES = 12 * 320 * 1024;
// Graph answers a new draft or attachment with its whole content, so an answer can be as large as the request.
const MAX_LARGE_SEND_ANSWER_BYTES = 8 * 1024 * 1024;
const LARGE_SEND_STEP_TIMEOUT_MS = 60_000;
// The worker renews an access token with 5 minutes or less left, so the upload must end sooner than that. It is also well
// inside the 15 minutes a send job may run: a slow upload ends as failed and not as an interrupted send.
const LARGE_SEND_TOTAL_MS = 4 * 60_000;
// Upload addresses carry their own authorization and live on Exchange Online, not on graph.microsoft.com.
const OUTLOOK_UPLOAD_HOSTS: ReadonlySet<string> = new Set(['outlook.office.com', 'outlook.office365.com']);

const DELTA_SELECT = 'id,conversationId,isRead,isDraft,flag,parentFolderId,receivedDateTime';

function mimeRequestBody(rawRfc822: string): Buffer {
  return Buffer.from(Buffer.from(rawRfc822, 'utf8').toString('base64'), 'utf8');
}

/** Length of `mimeRequestBody`, without building it. */
function mimeRequestBytes(rawRfc822: string): number {
  return 4 * Math.ceil(Buffer.byteLength(rawRfc822, 'utf8') / 3);
}

/**
 * HTTP 4xx (except 408 Request Timeout) is a definite pre-delivery rejection by Microsoft Graph;
 * 5xx and 408 may have been accepted upstream and must stay ambiguous.
 */
function isDefiniteSendStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408;
}

function assertSendAccepted(status: number, step: string): void {
  if (status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft Outlook access token expired');
  if (status < 200 || status >= 300) {
    throw new DomainError('MAILBOX_SEND_FAILED', 503, `Microsoft Graph ${step} failed (HTTP ${status})`, {
      definite: isDefiniteSendStatus(status),
      httpStatus: status,
    });
  }
}

function definiteSendFailure(step: string, reason: string, httpStatus?: number): DomainError {
  return new DomainError('MAILBOX_SEND_FAILED', 503, `Microsoft Graph ${step} failed before sending (${reason})`, {
    definite: true,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  });
}

function largeSendStepTimeout(deadline: number): number {
  const left = deadline - Date.now();
  if (left <= 0) throw definiteSendFailure('upload', 'took too long');
  return Math.min(left, LARGE_SEND_STEP_TIMEOUT_MS);
}

/** The upload address Graph answered with, only when it is https on Microsoft's own upload host. */
function outlookUploadUrl(raw: string | undefined): string {
  let url: URL | null = null;
  try {
    url = new URL(raw ?? '');
  } catch {
    url = null;
  }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || !OUTLOOK_UPLOAD_HOSTS.has(url.hostname.toLowerCase())) {
    throw definiteSendFailure('upload session', 'unexpected upload address');
  }
  return raw!;
}

function firstDeltaUrl(providerFolderId: string, pageSize: number): string {
  return `https://graph.microsoft.com/v1.0/me/mailFolders/${encodeURIComponent(providerFolderId)}/messages/delta?$top=${pageSize}&$select=${DELTA_SELECT}`;
}

/** A Graph answer that the same request will get again, as opposed to a throttled, expired or failed one. */
function isPermanentRefusal(status: number): boolean {
  return status >= 400 && status < 500 && ![401, 408, 410, 429].includes(status);
}

function classifyOutlookFolder(wellKnownName: string | undefined, displayName: string): { kind: WebmailFolderKind; sortOrder: number } {
  const key = (wellKnownName ?? displayName).trim().toLowerCase();
  switch (key) {
    case 'inbox':
      return { kind: 'inbox', sortOrder: 10 };
    case 'sentitems':
    case 'sent items':
      return { kind: 'sent', sortOrder: 20 };
    case 'drafts':
      return { kind: 'drafts', sortOrder: 30 };
    case 'archive':
      return { kind: 'archive', sortOrder: 40 };
    case 'junkemail':
    case 'junk email':
      return { kind: 'spam', sortOrder: 50 };
    case 'deleteditems':
    case 'deleted items':
      return { kind: 'trash', sortOrder: 60 };
    default:
      return { kind: 'custom', sortOrder: 100 };
  }
}

export class LudyMailOutlookConnector {
  readonly provider = 'outlook' as const;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly tenant: string;
  private readonly requestFn: MailboxRequestFn;
  private readonly egressOverrides: Partial<EgressOptions> | undefined;

  constructor(opts: {
    clientId: string;
    clientSecret: string;
    tenant?: string;
    requestFn?: MailboxRequestFn;
    egressOverrides?: Partial<EgressOptions>;
  }) {
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    const candidate = opts.tenant?.trim() || 'common';
    this.tenant = TENANT_SEGMENT_RE.test(candidate) ? candidate : 'common';
    this.requestFn = opts.requestFn ?? guardedRequest;
    this.egressOverrides = opts.egressOverrides;
  }

  authorizeUrl(args: WebmailOAuthAuthorizeArgs): string {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: args.redirectUri,
      response_type: 'code',
      response_mode: 'query',
      scope: LUDY_MAIL_OUTLOOK_SCOPES.join(' '),
      prompt: 'select_account',
      state: args.state,
      code_challenge: args.codeChallenge,
      code_challenge_method: 'S256',
    });
    const loginHint = args.loginHint?.trim();
    if (loginHint) params.set('login_hint', loginHint);
    return `https://login.microsoftonline.com/${encodeURIComponent(this.tenant)}/oauth2/v2.0/authorize?${params.toString()}`;
  }

  async exchangeCode(args: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<WebmailOAuthExchangeResult> {
    const form = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code: args.code,
      redirect_uri: args.redirectUri,
      grant_type: 'authorization_code',
      scope: LUDY_MAIL_OUTLOOK_SCOPES.join(' '),
      code_verifier: args.codeVerifier,
    });
    const tokenRes = await providerOAuthJsonRequest<{
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    }>(
      'outlook',
      `https://login.microsoftonline.com/${encodeURIComponent(this.tenant)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: Buffer.from(form.toString(), 'utf8'),
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    if (tokenRes.status < 200 || tokenRes.status >= 300 || !tokenRes.data?.access_token) {
      throw new DomainError('OAUTH_EXCHANGE_FAILED', 503, 'Failed to exchange Microsoft Outlook OAuth authorization code');
    }

    const rawScope = typeof tokenRes.data.scope === 'string' ? tokenRes.data.scope.trim() : '';
    const granted = new Set(rawScope ? rawScope.split(/\s+/).map((s) => s.toLowerCase()) : []);
    if (!granted.has('mail.readwrite') || !granted.has('mail.send')) {
      throw new DomainError(
        'MAILBOX_SCOPE_MISSING',
        422,
        'Microsoft Outlook mailbox requires Mail.ReadWrite and Mail.Send permissions',
      );
    }

    const meRes = await providerOAuthJsonRequest<{
      mail?: string | null;
      userPrincipalName?: string | null;
      displayName?: string | null;
    }>(
      'outlook',
      'https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,displayName',
      {
        method: 'GET',
        headers: { authorization: `Bearer ${tokenRes.data.access_token}` },
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    const emailAddress = extractBareEmail(meRes.data?.mail) ?? extractBareEmail(meRes.data?.userPrincipalName);
    if (meRes.status < 200 || meRes.status >= 300 || !emailAddress) {
      throw new DomainError('MAILBOX_PROFILE_FAILED', 503, 'Failed to read connected Microsoft Outlook profile');
    }

    const expiresAt = tokenRes.data.expires_in
      ? new Date(Date.now() + Math.max(60, tokenRes.data.expires_in) * 1000).toISOString()
      : null;
    const scopes = (tokenRes.data.scope ?? LUDY_MAIL_OUTLOOK_SCOPES.join(' '))
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 32);

    return {
      emailAddress,
      displayName: (meRes.data?.displayName?.trim() || emailAddress).slice(0, 200),
      scopes,
      expiresAt,
      secret: zWebmailOAuthSecret.parse({
        kind: 'oauth',
        accessToken: tokenRes.data.access_token,
        refreshToken: tokenRes.data.refresh_token ?? null,
        scopes,
        expiresAt,
      }),
    };
  }

  async refreshToken(refreshToken: string): Promise<WebmailOAuthSecret> {
    const form = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
      scope: LUDY_MAIL_OUTLOOK_SCOPES.join(' '),
    });
    const res = await providerOAuthJsonRequest<{
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_codes?: number[];
    }>(
      'outlook',
      `https://login.microsoftonline.com/${encodeURIComponent(this.tenant)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: Buffer.from(form.toString(), 'utf8'),
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
      // unauthorized_client occurs when switching OAuth clients (e.g. CRM_* -> MAIL_*): prompt reconnect.
      // Keep invalid_client and Entra AADSTS700016 (app not found in tenant / operator misconfig) at 503
      // so a secret rotation or wrong client/tenant setting never expires healthy mailboxes.
      const isAppNotFound =
        res.data?.error === 'unauthorized_client' &&
        Array.isArray(res.data?.error_codes) &&
        res.data.error_codes.includes(700016);
      const revoked =
        res.data?.error === 'invalid_grant' || (res.data?.error === 'unauthorized_client' && !isAppNotFound);
      throw new DomainError('OAUTH_REFRESH_FAILED', revoked ? 401 : 503, 'Microsoft Outlook token refresh failed');
    }
    const expiresAt = res.data.expires_in
      ? new Date(Date.now() + Math.max(60, res.data.expires_in) * 1000).toISOString()
      : null;
    const scopes = (res.data.scope ?? LUDY_MAIL_OUTLOOK_SCOPES.join(' '))
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 32);
    return zWebmailOAuthSecret.parse({
      kind: 'oauth',
      accessToken: res.data.access_token,
      refreshToken: res.data.refresh_token ?? refreshToken,
      scopes,
      expiresAt,
    });
  }

  async revokeOAuthToken(_token: string): Promise<WebmailRevokeResult> {
    // Microsoft Identity Platform does not expose an unprivileged single-token revoke endpoint;
    // dropping the sealed credential locally terminates all Ludy access immediately.
    return { revoked: true };
  }

  private async resolveWellKnownFolderIds(accessToken: string): Promise<{ wellKnownById: Map<string, string>; complete: boolean }> {
    const wellKnownById = new Map<string, string>();
    let complete = true;
    for (let i = 0; i < OUTLOOK_WELL_KNOWN_FOLDERS.length; i += WELL_KNOWN_LOOKUP_CONCURRENCY) {
      const results = await Promise.all(
        OUTLOOK_WELL_KNOWN_FOLDERS.slice(i, i + WELL_KNOWN_LOOKUP_CONCURRENCY).map(async (wellKnownName) => {
          const res = await providerOAuthJsonRequest<{ id?: string }>(
            'outlook',
            `https://graph.microsoft.com/v1.0/me/mailFolders/${wellKnownName}?$select=id`,
            {
              method: 'GET',
              headers: { authorization: `Bearer ${accessToken}` },
            },
            this.requestFn,
            this.egressOverrides,
            'Ludy-Mail/1',
          );
          return { wellKnownName, res };
        }),
      );
      for (const { wellKnownName, res } of results) {
        if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft Outlook access token expired');
        if (isPermanentRefusal(res.status)) continue;
        if (res.status < 200 || res.status >= 300) {
          complete = false;
          console.warn(`[mail-outlook] folder lookup ${wellKnownName} failed (HTTP ${res.status}): user folders wait`);
          continue;
        }
        if (res.data?.id) wellKnownById.set(res.data.id, wellKnownName);
      }
    }
    return { wellKnownById, complete };
  }

  async listFolders(accessToken: string): Promise<WebmailFolderSummary[]> {
    return (await this.discoverFolders(accessToken)).folders;
  }

  private async discoverFolders(
    accessToken: string,
  ): Promise<{
    folders: WebmailFolderSummary[];
    skippedFolderIds: ReadonlySet<string>;
    systemFoldersKnown: boolean;
    foldersComplete: boolean;
  }> {
    const MAX_GRAPH_PAGES = 20;
    const MAX_FOLDERS = 500;
    const { wellKnownById, complete } = await this.resolveWellKnownFolderIds(accessToken);
    const folders: WebmailFolderSummary[] = [];
    const skippedFolderIds = new Set<string>();
    const seenIds = new Set<string>();
    const queue: Array<{ url: string; prefix: string; skipped: boolean }> = [
      {
        url: 'https://graph.microsoft.com/v1.0/me/mailFolders?$top=100&$select=id,displayName,childFolderCount',
        prefix: '',
        skipped: false,
      },
    ];
    let pagesFetched = 0;
    let customSort = 100;
    let listingComplete = true;

    while (queue.length > 0 && pagesFetched < MAX_GRAPH_PAGES && folders.length < MAX_FOLDERS) {
      const next = queue.shift()!;
      const validated = assertAllowedOAuthMailboxUrl('outlook', next.url);
      if (validated.hostname.toLowerCase() !== 'graph.microsoft.com') {
        throw new DomainError('MAILBOX_HOST_BLOCKED', 400, 'Microsoft Graph pagination link must target graph.microsoft.com');
      }
      pagesFetched += 1;
      const res = await providerOAuthJsonRequest<{
        value?: Array<{ id?: string; displayName?: string; childFolderCount?: number }>;
        '@odata.nextLink'?: string;
      }>(
        'outlook',
        validated.toString(),
        {
          method: 'GET',
          headers: { authorization: `Bearer ${accessToken}` },
        },
        this.requestFn,
        this.egressOverrides,
        'Ludy-Mail/1',
      );
      if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft Outlook access token expired');
      if (res.status < 200 || res.status >= 300) {
        throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Microsoft Graph folder list failed (HTTP ${res.status})`);
      }

      for (const item of res.data?.value ?? []) {
        if (folders.length >= MAX_FOLDERS) {
          listingComplete = false;
          break;
        }
        if (!item.id || !item.displayName || seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        const fullName = next.prefix ? `${next.prefix}/${item.displayName}` : item.displayName;
        const wellKnownName = wellKnownById.get(item.id);
        const cls = next.prefix
          ? { kind: 'custom' as const, sortOrder: 100 }
          : classifyOutlookFolder(wellKnownName, item.displayName);
        const skipped = next.skipped || OUTLOOK_SKIPPED_TREES.has(wellKnownName ?? '');
        if (skipped) skippedFolderIds.add(item.id.slice(0, 256));
        folders.push({
          providerFolderId: item.id.slice(0, 256),
          name: fullName.slice(0, 200),
          kind: cls.kind,
          sortOrder: cls.kind === 'custom' ? customSort++ : cls.sortOrder,
        });
        if ((item.childFolderCount ?? 0) > 0) {
          if (pagesFetched + queue.length < MAX_GRAPH_PAGES) {
            queue.push({
              url: `https://graph.microsoft.com/v1.0/me/mailFolders/${encodeURIComponent(item.id)}/childFolders?$top=100&$select=id,displayName,childFolderCount`,
              prefix: fullName,
              skipped: skipped || OUTLOOK_SKIPPED_SUBTREE_KINDS.has(cls.kind),
            });
          } else {
            listingComplete = false;
          }
        }
      }

      const nextLink = res.data?.['@odata.nextLink'];
      if (typeof nextLink === 'string' && nextLink.length > 0) {
        if (pagesFetched + queue.length < MAX_GRAPH_PAGES) {
          queue.unshift({ url: nextLink, prefix: next.prefix, skipped: next.skipped });
        } else {
          listingComplete = false;
        }
      }
    }
    if (queue.length > 0) listingComplete = false;

    const foldersComplete =
      complete &&
      listingComplete &&
      folders.some((f) => f.kind === 'inbox');

    return {
      folders: folders.sort((a, b) => a.sortOrder - b.sortOrder),
      skippedFolderIds,
      systemFoldersKnown: complete,
      foldersComplete,
    };
  }

  async sendMime(args: { accessToken: string; rawRfc822: string }): Promise<void> {
    if (mimeRequestBytes(args.rawRfc822) > MAX_MIME_REQUEST_BYTES) {
      const detached = detachOutboundFiles(args.rawRfc822);
      if (detached) {
        await this.sendWithUploadedFiles(args.accessToken, detached.rawRfc822, detached.files);
        return;
      }
    }
    const res = await providerOAuthJsonRequest<Record<string, unknown>>(
      'outlook',
      'https://graph.microsoft.com/v1.0/me/sendMail',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${args.accessToken}`,
          'content-type': 'text/plain',
        },
        body: mimeRequestBody(args.rawRfc822),
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    assertSendAccepted(res.status, 'sendMail');
  }

  /**
   * Sends an email too large for one request (#13982): saves it as a draft without its files, adds each file, then sends
   * the draft. Nothing goes out before the last step, so a failure up to there is a definite one and the draft is removed.
   */
  private async sendWithUploadedFiles(
    accessToken: string,
    rawRfc822: string,
    files: readonly DetachedOutboundFile[],
  ): Promise<void> {
    const deadline = Date.now() + LARGE_SEND_TOTAL_MS;
    if (mimeRequestBytes(rawRfc822) > MAX_MIME_REQUEST_BYTES) {
      throw new DomainError('MAIL_ATTACHMENT_TOO_LARGE', 422, 'Nội dung thư quá lớn để gửi qua Outlook');
    }

    let draftUrl: string | null = null;
    try {
      const draft = await this.largeSendStep<{ id?: string }>(accessToken, deadline, 'draft', '/me/messages', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: mimeRequestBody(rawRfc822),
      });
      if (!draft?.id) throw definiteSendFailure('draft', 'no id');
      draftUrl = `/me/messages/${encodeURIComponent(draft.id)}`;
      for (const file of files) await this.addFileToDraft(accessToken, deadline, draftUrl, file);
    } catch (error) {
      if (draftUrl) await this.deleteDraft(accessToken, draftUrl);
      if (error instanceof DomainError) throw error;
      // The reason only: an upload address in a log would let its reader write to the draft.
      throw definiteSendFailure('upload', error instanceof EgressError ? error.code : 'unknown');
    }

    // No answer here (a timeout, a dropped connection) means the email may be on its way: the draft is left alone.
    const sent = await this.graphRequest(accessToken, `${draftUrl}/send`, { method: 'POST' }, LARGE_SEND_STEP_TIMEOUT_MS);
    try {
      assertSendAccepted(sent.status, 'send');
    } catch (error) {
      if (isDefiniteSendStatus(sent.status)) await this.deleteDraft(accessToken, draftUrl);
      throw error;
    }
  }

  private async addFileToDraft(
    accessToken: string,
    deadline: number,
    draftUrl: string,
    file: DetachedOutboundFile,
  ): Promise<void> {
    const total = file.content.byteLength;
    const shown = { name: file.filename, contentType: file.contentType, isInline: file.isInline, ...(file.contentId ? { contentId: file.contentId } : {}) };
    const json = { 'content-type': 'application/json' };
    if (total < MIN_UPLOAD_SESSION_BYTES) {
      await this.largeSendStep(accessToken, deadline, 'attachment', `${draftUrl}/attachments`, {
        method: 'POST',
        headers: json,
        body: Buffer.from(
          JSON.stringify({ '@odata.type': '#microsoft.graph.fileAttachment', ...shown, contentBytes: file.content.toString('base64') }),
          'utf8',
        ),
      });
      return;
    }

    const session = await this.largeSendStep<{ uploadUrl?: string }>(
      accessToken,
      deadline,
      'upload session',
      `${draftUrl}/attachments/createUploadSession`,
      {
        method: 'POST',
        headers: json,
        body: Buffer.from(JSON.stringify({ AttachmentItem: { attachmentType: 'file', size: total, ...shown } }), 'utf8'),
      },
    );
    const uploadUrl = outlookUploadUrl(session?.uploadUrl);
    for (let start = 0; start < total; start += UPLOAD_CHUNK_BYTES) {
      const chunk = file.content.subarray(start, start + UPLOAD_CHUNK_BYTES);
      // No authorization header: the address carries its own, and the access token stays with graph.microsoft.com.
      const res = await this.requestFn(
        uploadUrl,
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/octet-stream',
            'content-range': `bytes ${start}-${start + chunk.byteLength - 1}/${total}`,
          },
          body: chunk,
        },
        {
          timeoutMs: largeSendStepTimeout(deadline),
          maxBytes: 1_500_000,
          overLimit: 'fail',
          httpsOnly: true,
          maxRedirects: 0,
          hostAllowed: (host) => OUTLOOK_UPLOAD_HOSTS.has(host.toLowerCase()),
          userAgent: 'Ludy-Mail/1',
          ...this.egressOverrides,
        },
      );
      const isFinalChunk = start + chunk.byteLength >= total;
      if (isFinalChunk) {
        // Microsoft Graph answers 201 Created only once the final chunk completes the upload session.
        if (res.status !== 201) {
          throw definiteSendFailure('upload', `incomplete upload (HTTP ${res.status})`, res.status);
        }
      } else if (res.status !== 200 && res.status !== 202) {
        throw definiteSendFailure('upload', `HTTP ${res.status}`, res.status);
      }
    }
  }

  /** One step before the email is sent: whatever goes wrong in it, nothing went out. */
  private async largeSendStep<T>(
    accessToken: string,
    deadline: number,
    step: string,
    path: string,
    req: { method: 'POST'; headers: Record<string, string>; body: Buffer },
  ): Promise<T | null> {
    const res = await this.graphRequest<T>(accessToken, path, req, largeSendStepTimeout(deadline));
    if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft Outlook access token expired');
    if (res.status < 200 || res.status >= 300) throw definiteSendFailure(step, `HTTP ${res.status}`, res.status);
    return res.data;
  }

  private graphRequest<T>(
    accessToken: string,
    path: string,
    req: { method: 'POST' | 'PATCH' | 'DELETE'; headers?: Record<string, string>; body?: Buffer },
    timeoutMs: number,
  ): Promise<{ status: number; data: T | null }> {
    return providerOAuthJsonRequest<T>(
      'outlook',
      `https://graph.microsoft.com/v1.0${path}`,
      // An empty body still goes with its length, which Graph wants on a POST.
      {
        method: req.method,
        headers: { ...req.headers, authorization: `Bearer ${accessToken}` },
        ...(req.method === 'POST' || req.method === 'PATCH' ? { body: req.body ?? Buffer.alloc(0) } : {}),
      },
      this.requestFn,
      { timeoutMs, maxBytes: MAX_LARGE_SEND_ANSWER_BYTES, ...this.egressOverrides },
      'Ludy-Mail/1',
    );
  }

  /** Best effort: a draft that stays behind is only clutter in the person's Drafts folder. */
  private async deleteDraft(accessToken: string, draftUrl: string): Promise<void> {
    try {
      const res = await this.graphRequest(accessToken, draftUrl, { method: 'DELETE' }, 15_000);
      if (res.status >= 300 && res.status !== 404) console.warn(`[mail-outlook] draft of a failed send not removed (HTTP ${res.status})`);
    } catch (error) {
      console.warn(`[mail-outlook] draft of a failed send not removed (${error instanceof EgressError ? error.code : 'unknown'})`);
    }
  }

  private async getMessageMime(accessToken: string, providerMessageId: string): Promise<Uint8Array | null> {
    const url = `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(providerMessageId)}/$value`;
    const validated = assertAllowedOAuthMailboxUrl('outlook', url);
    let res: Awaited<ReturnType<MailboxRequestFn>>;
    try {
      res = await this.requestFn(
        validated.toString(),
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'user-agent': 'Ludy-Mail/1',
          },
        },
        {
          timeoutMs: 20_000,
          maxBytes: 25 * 1024 * 1024,
          overLimit: 'fail',
          httpsOnly: true,
          maxRedirects: 0,
          hostAllowed: (host) => host.toLowerCase() === 'graph.microsoft.com',
          ...this.egressOverrides,
        },
      );
    } catch (error) {
      if (error instanceof EgressError && error.code === 'too_large') {
        console.warn(`[mail-outlook] skipping oversized MIME message ${providerMessageId.slice(0, 16)} (>25 MiB)`);
        return null;
      }
      throw error;
    }
    if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft Outlook access token expired');
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300) {
      throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Microsoft Graph MIME fetch failed (HTTP ${res.status})`, {
        httpStatus: res.status,
      });
    }
    return new Uint8Array(res.body);
  }

  async syncIncremental(
    accessToken: string,
    cursor: string | null,
    opts?: {
      maxMessages?: number;
      maxRawBytes?: number;
      /**
       * Per-folder delta links loaded from ludy_mail.folder.delta_link.
       * When supplied, delta links are persisted per folder outside sync_cursor so mailboxes with
       * many custom folders never hit the 64K cursor limit or evict folder sync state.
       */
      folderDeltaLinks?: Readonly<Record<string, string>>;
    },
  ): Promise<WebmailSyncBatchResult> {
    const maxMessages = Math.min(Math.max(opts?.maxMessages ?? 50, 1), 100);
    const maxRawBytes =
      opts?.maxRawBytes !== undefined && Number.isFinite(opts.maxRawBytes) && opts.maxRawBytes > 0
        ? Math.floor(opts.maxRawBytes)
        : null;
    const perFolderMode = opts?.folderDeltaLinks !== undefined;
    const { folders, skippedFolderIds, systemFoldersKnown, foldersComplete } = await this.discoverFolders(accessToken);
    const listedIds = new Set(folders.map((f) => f.providerFolderId));

    interface OutlookPendingItem {
      id: string;
      conversationId: string;
      providerFolderId: string;
      isRead: boolean;
      isFlagged: boolean;
      receivedDateTime: string | null;
      /** Absent for the user's own folders, which hold both sent and received mail: the sender decides. */
      direction?: 'inbound' | 'outbound';
      /** Failed downloads so far, counted for the user's own folders only. */
      attempts?: number;
    }

    const externalDeltaByFolder: Record<string, string> = {};
    if (perFolderMode && opts?.folderDeltaLinks) {
      for (const [id, link] of Object.entries(opts.folderDeltaLinks)) {
        if (typeof link === 'string' && link.length > 0 && link.length <= MAX_FOLDER_DELTA_LINK_CHARS) {
          externalDeltaByFolder[id] = link;
        }
      }
    }

    let legacyDeltaByFolder: Record<string, string> = {};
    let pendingItems: OutlookPendingItem[] = [];
    let customFolderOffset = 0;
    if (cursor) {
      try {
        const parsed = JSON.parse(cursor) as {
          folderDeltaLinks?: Record<string, string>;
          pendingItems?: unknown[];
          customFolderOffset?: unknown;
        };
        if (parsed && typeof parsed === 'object') {
          if (parsed.folderDeltaLinks && typeof parsed.folderDeltaLinks === 'object') {
            for (const [id, link] of Object.entries(parsed.folderDeltaLinks)) {
              if (
                typeof link === 'string' &&
                link.length > 0 &&
                (!perFolderMode || link.length <= MAX_FOLDER_DELTA_LINK_CHARS)
              ) {
                legacyDeltaByFolder[id] = link;
              }
            }
          }
          if (Number.isSafeInteger(parsed.customFolderOffset) && (parsed.customFolderOffset as number) > 0) {
            customFolderOffset = parsed.customFolderOffset as number;
          }
          if (Array.isArray(parsed.pendingItems)) {
            pendingItems = parsed.pendingItems.filter(
              (item): item is OutlookPendingItem =>
                Boolean(item) &&
                typeof item === 'object' &&
                typeof (item as Partial<OutlookPendingItem>).id === 'string' &&
                typeof (item as Partial<OutlookPendingItem>).conversationId === 'string' &&
                typeof (item as Partial<OutlookPendingItem>).providerFolderId === 'string' &&
                typeof (item as Partial<OutlookPendingItem>).isRead === 'boolean' &&
                typeof (item as Partial<OutlookPendingItem>).isFlagged === 'boolean' &&
                ((item as Partial<OutlookPendingItem>).receivedDateTime === null ||
                  typeof (item as Partial<OutlookPendingItem>).receivedDateTime === 'string') &&
                ((item as Partial<OutlookPendingItem>).direction === undefined ||
                  (item as Partial<OutlookPendingItem>).direction === 'inbound' ||
                  (item as Partial<OutlookPendingItem>).direction === 'outbound'),
            );
          }
        }
      } catch {
        legacyDeltaByFolder = {};
        pendingItems = [];
        customFolderOffset = 0;
      }
    }

    const deltaByFolder: Record<string, string> = perFolderMode
      ? { ...legacyDeltaByFolder, ...externalDeltaByFolder }
      : { ...legacyDeltaByFolder };
    const dirtyFolderLinks: Record<string, string | null> = {};

    const upserts: WebmailSyncedRawMessage[] = [];
    const deletedProviderMessageIds: string[] = [];
    const flagUpdates: WebmailFlagUpdate[] = [];
    // Preserve existing cursors for every folder so a capped pass never resets or skips untouched folders.
    const nextDeltaByFolder: Record<string, string> = { ...deltaByFolder };
    let nextPendingItems: OutlookPendingItem[] = [];
    // Kept apart, so a message of a user folder that fails can never hold up the system folders.
    let userPendingItems = pendingItems.filter((item) => item.direction === undefined);
    pendingItems = pendingItems.filter((item) => item.direction !== undefined);
    let rawBytes = 0;
    let byteCapReached = false;

    const recordFolderLink = (folderId: string, url: string): void => {
      if (perFolderMode && url.length > MAX_FOLDER_DELTA_LINK_CHARS) {
        console.warn('[mail-outlook] dropping oversized delta link (>8192 chars) for a folder');
        delete nextDeltaByFolder[folderId];
        dirtyFolderLinks[folderId] = null;
        return;
      }
      nextDeltaByFolder[folderId] = url;
      if (perFolderMode) {
        if (externalDeltaByFolder[folderId] === url) {
          delete dirtyFolderLinks[folderId];
        } else {
          dirtyFolderLinks[folderId] = url;
        }
      }
    };
    const clearFolderLink = (folderId: string): void => {
      delete nextDeltaByFolder[folderId];
      if (perFolderMode) dirtyFolderLinks[folderId] = null;
    };
    const buildPerFolderUpdates = (): Record<string, string | null> => {
      const updates: Record<string, string | null> = {};
      // Migrate any legacy sync_cursor links for listed, non-skipped folders into ludy_mail.folder.delta_link.
      for (const id of Object.keys(legacyDeltaByFolder)) {
        if (Object.hasOwn(externalDeltaByFolder, id)) continue;
        if (!listedIds.has(id) || skippedFolderIds.has(id)) continue;
        const val = Object.hasOwn(nextDeltaByFolder, id) ? nextDeltaByFolder[id] : undefined;
        if (typeof val === 'string' && val.length > 0 && val.length <= MAX_FOLDER_DELTA_LINK_CHARS) {
          updates[id] = val;
        }
      }
      for (const [id, val] of Object.entries(dirtyFolderLinks)) {
        if (val === null) {
          if (Object.hasOwn(externalDeltaByFolder, id)) updates[id] = null;
          else delete updates[id];
        } else if (listedIds.has(id) && !skippedFolderIds.has(id) && val.length <= MAX_FOLDER_DELTA_LINK_CHARS) {
          updates[id] = val;
        }
      }
      for (const id of Object.keys(externalDeltaByFolder)) {
        if ((foldersComplete && !listedIds.has(id)) || skippedFolderIds.has(id)) updates[id] = null;
      }
      return updates;
    };

    const buildCursor = (systemPending: OutlookPendingItem[]): string => {
      const pending = [...systemPending, ...userPendingItems];
      return JSON.stringify({
        ...(perFolderMode ? {} : { folderDeltaLinks: nextDeltaByFolder }),
        ...(pending.length > 0 ? { pendingItems: pending } : {}),
        ...(customFolderOffset > 0 ? { customFolderOffset } : {}),
      });
    };
    const serializeCursor = (pending: OutlookPendingItem[]): string => {
      const withPending = buildCursor(pending);
      return withPending.length <= MAX_CURSOR_BYTES ? withPending : buildCursor([]);
    };

    // Drain any buffered pendingItems from a prior capped pass before fetching new delta pages.
    if (pendingItems.length > 0) {
      for (let i = 0; i < pendingItems.length; i += 1) {
        if (upserts.length >= maxMessages) {
          nextPendingItems = pendingItems.slice(i);
          break;
        }
        const item = pendingItems[i]!;
        const mimeBytes = await this.getMessageMime(accessToken, item.id);
        if (mimeBytes) {
          const msgBytes = mimeBytes.byteLength;
          if (maxRawBytes !== null && upserts.length > 0 && rawBytes + msgBytes > maxRawBytes) {
            nextPendingItems = pendingItems.slice(i);
            byteCapReached = true;
            break;
          }
          upserts.push({
            providerMessageId: item.id,
            providerThreadId: item.conversationId,
            providerFolderIds: [item.providerFolderId],
            rawRfc822: mimeBytes,
            isRead: item.isRead,
            isFlagged: item.isFlagged,
            internalDate: item.receivedDateTime,
            ...(item.direction ? { direction: item.direction } : {}),
          });
          rawBytes += msgBytes;
          if (maxRawBytes !== null && rawBytes >= maxRawBytes) {
            nextPendingItems = pendingItems.slice(i + 1);
            byteCapReached = true;
            break;
          }
        } else {
          flagUpdates.push({
            providerMessageId: item.id,
            isRead: item.isRead,
            isFlagged: item.isFlagged,
            providerFolderIds: [item.providerFolderId],
          });
        }
      }
      return {
        folders,
        ...(skippedFolderIds.size > 0 ? { skippedProviderFolderIds: [...skippedFolderIds] } : {}),
        upserts,
        deletedProviderMessageIds,
        flagUpdates,
        ...(perFolderMode ? { folderDeltaLinks: buildPerFolderUpdates() } : {}),
        nextCursor: serializeCursor(nextPendingItems),
      };
    }

    const syncFolders = folders
      .filter((f) => f.kind === 'inbox' || f.kind === 'sent' || f.kind === 'archive' || f.kind === 'trash' || f.kind === 'spam')
      .slice(0, 6);

    const capReached = () => upserts.length >= maxMessages || byteCapReached;

    /** Reads the messages left over from user folders. False when one failed and the rest must wait for a later pass. */
    const drainUserPending = async (): Promise<boolean> => {
      while (userPendingItems.length > 0 && !capReached()) {
        const item = userPendingItems[0]!;
        let mimeBytes: Uint8Array | null;
        try {
          mimeBytes = await this.getMessageMime(accessToken, item.id);
        } catch (error) {
          let status = 0;
          if (error instanceof DomainError && error.code === 'MAILBOX_SYNC_FAILED') {
            status = Number(error.details?.['httpStatus'] ?? 0);
          } else if (!(error instanceof EgressError)) {
            throw error;
          }
          const attempts = (item.attempts ?? 0) + (status === 429 ? 0 : 1);
          const rest = userPendingItems.slice(1);
          if (isPermanentRefusal(status) || attempts >= MAX_USER_MESSAGE_ATTEMPTS) {
            console.warn(`[mail-outlook] giving up on message ${item.id.slice(0, 16)} of a user folder (HTTP ${status})`);
            userPendingItems = rest;
            continue;
          }
          // To the back, so the messages behind it are read first next time.
          userPendingItems = [...rest, { ...item, attempts }];
          return false;
        }
        if (mimeBytes) {
          if (maxRawBytes !== null && upserts.length > 0 && rawBytes + mimeBytes.byteLength > maxRawBytes) {
            byteCapReached = true;
            return true;
          }
          upserts.push({
            providerMessageId: item.id,
            providerThreadId: item.conversationId,
            providerFolderIds: [item.providerFolderId],
            rawRfc822: mimeBytes,
            isRead: item.isRead,
            isFlagged: item.isFlagged,
            internalDate: item.receivedDateTime,
          });
          rawBytes += mimeBytes.byteLength;
          if (maxRawBytes !== null && rawBytes >= maxRawBytes) byteCapReached = true;
        }
        userPendingItems = userPendingItems.slice(1);
      }
      return true;
    };

    const syncOneFolder = async (folder: WebmailFolderSummary): Promise<void> => {
      const isUserFolder = folder.kind === 'custom';
      const direction = folder.kind === 'sent' ? 'outbound' : 'inbound';
      const firstUrl = firstDeltaUrl(
        folder.providerFolderId,
        isUserFolder ? USER_FOLDER_PAGE_SIZE : SYSTEM_FOLDER_PAGE_SIZE,
      );
      let url: string | undefined = deltaByFolder[folder.providerFolderId] ?? firstUrl;

      for (let page = 0; page < 5 && url; page += 1) {
        if (capReached()) break;

        const validated = assertAllowedOAuthMailboxUrl('outlook', url);
        if (validated.hostname.toLowerCase() !== 'graph.microsoft.com') {
          throw new DomainError('MAILBOX_HOST_BLOCKED', 400, 'Microsoft Graph delta link must target graph.microsoft.com');
        }
        const res = await providerOAuthJsonRequest<{
          value?: Array<{
            id?: string;
            conversationId?: string;
            isRead?: boolean;
            isDraft?: boolean;
            flag?: { flagStatus?: string };
            parentFolderId?: string;
            receivedDateTime?: string;
            '@removed'?: { reason?: string };
          }>;
          '@odata.nextLink'?: string;
          '@odata.deltaLink'?: string;
        }>(
          'outlook',
          validated.toString(),
          {
            method: 'GET',
            headers: { authorization: `Bearer ${accessToken}` },
          },
          this.requestFn,
          this.egressOverrides,
          'Ludy-Mail/1',
        );
        if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft Outlook access token expired');
        if (res.status === 410) {
          // Expired deltaLink -> reset and re-fetch from scratch.
          delete deltaByFolder[folder.providerFolderId];
          clearFolderLink(folder.providerFolderId);
          url = firstUrl;
          continue;
        }
        if (isUserFolder && isPermanentRefusal(res.status)) {
          // One folder Microsoft will not read (deleted meanwhile, a search folder) must not stop the mailbox.
          console.warn(`[mail-outlook] skipping a user folder Microsoft Graph refused (HTTP ${res.status})`);
          clearFolderLink(folder.providerFolderId);
          return;
        }
        if (res.status < 200 || res.status >= 300) {
          throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Microsoft Graph delta failed (HTTP ${res.status})`);
        }

        const pageItems = res.data?.value ?? [];
        const enqueueRemaining = (startIdx: number) => {
          for (let j = startIdx; j < pageItems.length; j += 1) {
            const rem = pageItems[j];
            if (!rem?.id) continue;
            if (rem['@removed']) {
              deletedProviderMessageIds.push(rem.id);
              continue;
            }
            if (rem.isDraft === true) continue;
            (isUserFolder ? userPendingItems : nextPendingItems).push({
              id: rem.id,
              conversationId: rem.conversationId ?? rem.id,
              providerFolderId: rem.parentFolderId ?? folder.providerFolderId,
              isRead: rem.isRead === true,
              isFlagged: rem.flag?.flagStatus === 'flagged',
              receivedDateTime: rem.receivedDateTime ?? null,
              ...(isUserFolder ? {} : { direction }),
            });
          }
        };

        let pageCapped = false;
        // A user folder queues its page: the caller drains it, with its own handling of failures.
        if (isUserFolder) enqueueRemaining(0);
        for (let idx = 0; idx < (isUserFolder ? 0 : pageItems.length); idx += 1) {
          const item = pageItems[idx]!;
          if (!item.id) continue;
          if (item['@removed']) {
            deletedProviderMessageIds.push(item.id);
            continue;
          }
          if (item.isDraft === true) continue;
          if (upserts.length >= maxMessages) {
            enqueueRemaining(idx);
            pageCapped = true;
            break;
          }
          const isRead = item.isRead === true;
          const isFlagged = item.flag?.flagStatus === 'flagged';
          const mimeBytes = await this.getMessageMime(accessToken, item.id);
          if (mimeBytes) {
            const msgBytes = mimeBytes.byteLength;
            if (maxRawBytes !== null && upserts.length > 0 && rawBytes + msgBytes > maxRawBytes) {
              enqueueRemaining(idx);
              byteCapReached = true;
              pageCapped = true;
              break;
            }
            upserts.push({
              providerMessageId: item.id,
              providerThreadId: item.conversationId ?? item.id,
              providerFolderIds: [item.parentFolderId ?? folder.providerFolderId],
              rawRfc822: mimeBytes,
              isRead,
              isFlagged,
              internalDate: item.receivedDateTime ?? null,
              direction,
            });
            rawBytes += msgBytes;
            if (maxRawBytes !== null && rawBytes >= maxRawBytes) {
              enqueueRemaining(idx + 1);
              byteCapReached = true;
              pageCapped = true;
              break;
            }
          } else {
            flagUpdates.push({
              providerMessageId: item.id,
              isRead,
              isFlagged,
              providerFolderIds: [item.parentFolderId ?? folder.providerFolderId],
            });
          }
        }

        let nextPageUrl: string | undefined;
        if (typeof res.data?.['@odata.deltaLink'] === 'string') {
          const deltaValidated = assertAllowedOAuthMailboxUrl('outlook', res.data['@odata.deltaLink']);
          if (deltaValidated.hostname.toLowerCase() === 'graph.microsoft.com') {
            recordFolderLink(folder.providerFolderId, deltaValidated.toString());
          }
        } else if (typeof res.data?.['@odata.nextLink'] === 'string') {
          const nextValidated = assertAllowedOAuthMailboxUrl('outlook', res.data['@odata.nextLink']);
          if (nextValidated.hostname.toLowerCase() === 'graph.microsoft.com') {
            // Save @odata.nextLink immediately so hitting the 5-page cap or byte/message cap resumes at the next page.
            const nextStr = nextValidated.toString();
            recordFolderLink(folder.providerFolderId, nextStr);
            nextPageUrl = nextStr;
          }
        }

        if (isUserFolder) {
          if (buildCursor(nextPendingItems).length > MAX_CURSOR_BYTES) {
            // No room to keep this page: read it again on the folder's next turn.
            userPendingItems = [];
            recordFolderLink(folder.providerFolderId, validated.toString());
            return;
          }
          if (!(await drainUserPending()) || userPendingItems.length > 0) return;
        }

        if (pageCapped) {
          // If cursor with pendingItems would overflow MAX_CURSOR_BYTES, retain current page URL and drop pendingItems.
          if (buildCursor(nextPendingItems).length > MAX_CURSOR_BYTES) {
            nextPendingItems = [];
            recordFolderLink(folder.providerFolderId, validated.toString());
          }
          break;
        }

        url = nextPageUrl;
      }
    };

    for (const folder of syncFolders) {
      if (capReached()) break;
      await syncOneFolder(folder);
    }

    // Only clear links of folders missing from a complete listing; an incomplete listing must not drop live state.
    for (const id of Object.keys(nextDeltaByFolder)) {
      if ((foldersComplete && !listedIds.has(id)) || skippedFolderIds.has(id)) clearFolderLink(id);
    }

    // Then the user's own folders, where Outlook rules file mail, each pass starting after the last one read.
    // Not while a system folder is unknown: one with a translated name (Drafts, say) would be taken for the user's own.
    const customFolders = folders.filter((f) => f.kind === 'custom' && !skippedFolderIds.has(f.providerFolderId));
    const startOffset = customFolders.length > 0 ? customFolderOffset % customFolders.length : 0;
    let customRead = 0;
    let noRoom = 0;
    let userFoldersOk = systemFoldersKnown && (await drainUserPending());
    for (let i = 0; i < customFolders.length && userFoldersOk; i += 1) {
      if (capReached() || userPendingItems.length > 0 || customRead >= MAX_CUSTOM_FOLDERS_PER_PASS) break;
      const index = (startOffset + i) % customFolders.length;
      const folder = customFolders[index]!;
      if (
        !perFolderMode &&
        !Object.hasOwn(deltaByFolder, folder.providerFolderId) &&
        buildCursor(nextPendingItems).length > MAX_CURSOR_BYTES_TO_START_FOLDER
      ) {
        noRoom += 1;
        continue;
      }
      customFolderOffset = (index + 1) % customFolders.length;
      customRead += 1;
      try {
        await syncOneFolder(folder);
      } catch (error) {
        // Keep what this pass already read; the folder's saved link has not moved, so its next turn tries again.
        if (error instanceof EgressError || (error instanceof DomainError && error.code === 'MAILBOX_SYNC_FAILED')) {
          console.warn('[mail-outlook] stopped at a user folder:', error.message);
          userFoldersOk = false;
        } else {
          throw error;
        }
      }
    }
    if (noRoom > 0) console.warn(`[mail-outlook] ${noRoom} user folders not read: the sync cursor is full`);

    // Legacy cursor mode: links can grow after a folder started. Dropping one only makes that folder start again.
    if (!perFolderMode) {
      for (const folder of [...customFolders].reverse()) {
        if (buildCursor(nextPendingItems).length <= MAX_CURSOR_BYTES) break;
        delete nextDeltaByFolder[folder.providerFolderId];
      }
    }

    const serializedCursor = serializeCursor(nextPendingItems);
    return {
      folders,
      foldersComplete,
      ...(skippedFolderIds.size > 0 ? { skippedProviderFolderIds: [...skippedFolderIds] } : {}),
      upserts,
      deletedProviderMessageIds,
      flagUpdates,
      ...(perFolderMode ? { folderDeltaLinks: buildPerFolderUpdates() } : {}),
      nextCursor: serializedCursor.length <= 65536 ? serializedCursor : cursor,
    };
  }

  async findSentByRfcMessageId(accessToken: string, rfcMessageId: string): Promise<WebmailSentLookupResult> {
    const trimmed = rfcMessageId.trim();
    if (!trimmed || /[\r\n]/.test(trimmed)) return { kind: 'not_found' };
    const escaped = trimmed.replace(/'/g, "''");
    const filter = `internetMessageId eq '${escaped}'`;
    const url = `https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages?$filter=${encodeURIComponent(filter)}&$select=id,conversationId&$top=1`;
    const res = await providerOAuthJsonRequest<{
      value?: Array<{ id?: string; conversationId?: string }>;
    }>(
      'outlook',
      url,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` },
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft Outlook access token expired');
    if (res.status < 200 || res.status >= 300) {
      throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Microsoft Graph sent lookup failed (HTTP ${res.status})`);
    }
    const hit = res.data?.value?.[0];
    if (!hit?.id) return { kind: 'not_found' };
    return {
      kind: 'found',
      providerMessageId: hit.id,
      providerThreadId: hit.conversationId ?? null,
    };
  }

  /**
   * Pushes read/unread, star/flag, and folder move changes to Microsoft Graph (#13642).
   * Applies PATCH (isRead/flag) before POST /move so the message ID is always valid during the
   * metadata update, and returns any new message ID assigned by Graph after moving.
   */
  async applyThreadChanges(
    accessToken: string,
    request: WebmailWritebackRequest,
  ): Promise<WebmailWritebackResult> {
    const moveTo = request.moveTo ?? null;
    const wellKnownDest: Readonly<Record<string, string>> = {
      INBOX: 'inbox',
      ARCHIVE: 'archive',
      SPAM: 'junkemail',
      TRASH: 'deleteditems',
    };
    const destinationId = moveTo
      ? (wellKnownDest[moveTo.providerFolderId] ?? moveTo.providerFolderId)
      : null;
    const movedMessages: WebmailWritebackMovedMessage[] = [];
    const notFoundIds = new Set<string>();
    let hasDeferredMessages = false;
    const eligibleMessages: WebmailWritebackRequest['messages'][number][] = [];
    for (const msg of request.messages) {
      if (!msg.providerMessageId) {
        hasDeferredMessages = true;
        continue;
      }
      // Skip unreconciled outbound RFC 5322 Message-ID placeholders until Sent sync stores the Graph ID.
      if (/^<[^>\s]+>$/.test(msg.providerMessageId.trim())) {
        hasDeferredMessages = true;
        continue;
      }
      eligibleMessages.push(msg);
    }

    const wrapOutlookError = (error: unknown, inMovePass: boolean, flagsApplied: boolean): never => {
      if (error instanceof DomainError && Array.isArray(error.details?.movedMessages)) {
        throw error;
      }
      if (movedMessages.length > 0 || inMovePass) {
        if (error instanceof DomainError) {
          throw new DomainError(error.code, error.status, error.message, {
            ...error.details,
            ...(inMovePass ? { failedMoveOnly: true, flagsApplied } : {}),
            movedMessages,
          });
        }
        throw new DomainError(
          'MAILBOX_WRITEBACK_FAILED',
          503,
          error instanceof Error ? error.message : 'Microsoft Graph writeback failed',
          {
            permanent: false,
            ...(inMovePass ? { failedMoveOnly: true, flagsApplied } : {}),
            movedMessages,
          },
        );
      }
      throw error;
    };

    // Pass 1: apply ALL PATCH (isRead/flag) updates before any POST /move so a move failure on one
    // message never discards unapplied read/flag updates on later messages (#13642).
    if (request.isRead != null || request.isFlagged != null) {
      try {
        for (const msg of eligibleMessages) {
          const currentId = msg.providerMessageId!;
          const shouldApplyRead = request.isRead != null && msg.eligibleForRead !== false;
          if (!shouldApplyRead && request.isFlagged == null) continue;
          const patchBody: Record<string, unknown> = {};
          if (shouldApplyRead) patchBody.isRead = request.isRead;
          if (request.isFlagged != null) {
            patchBody.flag = { flagStatus: request.isFlagged ? 'flagged' : 'notFlagged' };
          }
          const patchRes = await this.graphRequest<{ id?: string }>(
            accessToken,
            `/me/messages/${encodeURIComponent(currentId)}`,
            {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: Buffer.from(JSON.stringify(patchBody), 'utf8'),
            },
            20_000,
          );
          if (patchRes.status === 401) {
            throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft Outlook access token expired', {
              movedMessages,
            });
          }
          if (patchRes.status === 404) {
            notFoundIds.add(msg.messageId);
            continue;
          }
          if (patchRes.status < 200 || patchRes.status >= 300) {
            const permanent =
              patchRes.status >= 400 &&
              patchRes.status < 500 &&
              patchRes.status !== 408 &&
              patchRes.status !== 429;
            throw new DomainError(
              'MAILBOX_WRITEBACK_FAILED',
              503,
              `Microsoft Graph message patch failed (HTTP ${patchRes.status})`,
              { permanent, httpStatus: patchRes.status, movedMessages },
            );
          }
        }
      } catch (error) {
        wrapOutlookError(error, false, false);
      }
    }

    // Pass 2: execute ALL POST /move calls after metadata patches succeeded.
    if (moveTo && destinationId) {
      const flagsApplied = !hasDeferredMessages && (request.isRead != null || request.isFlagged != null);
      try {
        for (const msg of eligibleMessages) {
          if (notFoundIds.has(msg.messageId)) continue;
          if (msg.eligibleForMove === false) continue;
          if (
            msg.folderKind === 'sent' &&
            moveTo.folderKind !== 'trash' &&
            moveTo.folderKind !== 'spam'
          ) {
            continue;
          }
          let currentId = msg.providerMessageId!;
          if (msg.providerFolderId === moveTo.providerFolderId || msg.providerFolderId === destinationId) {
            movedMessages.push({ messageId: msg.messageId, providerMessageId: currentId });
            continue;
          }
          const moveRes = await this.graphRequest<{ id?: string }>(
            accessToken,
            `/me/messages/${encodeURIComponent(currentId)}/move`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: Buffer.from(JSON.stringify({ destinationId }), 'utf8'),
            },
            20_000,
          );
          if (moveRes.status === 401) {
            throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft Outlook access token expired', {
              movedMessages,
            });
          }
          if (moveRes.status === 404) {
            continue;
          }
          if (moveRes.status < 200 || moveRes.status >= 300) {
            const permanent =
              moveRes.status >= 400 &&
              moveRes.status < 500 &&
              moveRes.status !== 408 &&
              moveRes.status !== 429;
            throw new DomainError(
              'MAILBOX_WRITEBACK_FAILED',
              503,
              `Microsoft Graph message move failed (HTTP ${moveRes.status})`,
              {
                permanent,
                httpStatus: moveRes.status,
                failedMoveOnly: true,
                flagsApplied,
                movedMessages,
              },
            );
          }
          if (moveRes.data?.id) currentId = moveRes.data.id;
          movedMessages.push({ messageId: msg.messageId, providerMessageId: currentId });
        }
      } catch (error) {
        wrapOutlookError(error, true, flagsApplied);
      }
    }

    return {
      movedMessages,
      ...(hasDeferredMessages ? { hasDeferredMessages: true } : {}),
    };
  }
}
