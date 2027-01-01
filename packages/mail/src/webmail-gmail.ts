// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Gmail OAuth 2.0 PKCE connector (#13414, ADR-0071).
// All outbound calls go strictly through @ludy/kernel-runtime guardedRequest on official Google hosts.
import { randomUUID } from 'node:crypto';
import { DomainError, EgressError, guardedRequest, type EgressOptions } from '@ludy/kernel-runtime';
import {
  extractBareEmail,
  providerOAuthJsonRequest,
  type MailboxRequestFn,
} from './mailbox-oauth.ts';
import {
  zWebmailOAuthSecret,
  type WebmailFlagUpdate,
  type WebmailFolderKind,
  type WebmailFolderSummary,
  type WebmailOAuthAuthorizeArgs,
  type WebmailOAuthExchangeResult,
  type WebmailOAuthSecret,
  type WebmailRawSendResult,
  type WebmailRevokeResult,
  type WebmailSentLookupResult,
  type WebmailSyncBatchResult,
  type WebmailSyncedRawMessage,
  type WebmailWritebackMovedMessage,
  type WebmailWritebackRequest,
  type WebmailWritebackResult,
} from './webmail-types.ts';

export const LUDY_MAIL_GMAIL_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
] as const;

const GMAIL_SYSTEM_FOLDER_MAP: Readonly<Record<string, { kind: WebmailFolderKind; name: string; sortOrder: number }>> = {
  INBOX: { kind: 'inbox', name: 'Inbox', sortOrder: 10 },
  SENT: { kind: 'sent', name: 'Sent', sortOrder: 20 },
  DRAFT: { kind: 'drafts', name: 'Drafts', sortOrder: 30 },
  SPAM: { kind: 'spam', name: 'Spam', sortOrder: 50 },
  TRASH: { kind: 'trash', name: 'Trash', sortOrder: 60 },
};

// Primary folder priority is distinct from sidebar sortOrder: Gmail keeps SENT (and sometimes other labels)
// on trashed or spam messages, so TRASH/SPAM must rank first or sibling flag updates drop the Trash/Spam placement.
const GMAIL_PRIMARY_FOLDER_PRIORITY: Readonly<Record<string, number>> = {
  TRASH: 10,
  SPAM: 20,
  INBOX: 30,
  SENT: 40,
  DRAFT: 50,
};

const GMAIL_IGNORED_LABELS = new Set([
  'CHAT',
  'UNREAD',
  'STARRED',
  'IMPORTANT',
  'CATEGORY_PERSONAL',
  'CATEGORY_SOCIAL',
  'CATEGORY_PROMOTIONS',
  'CATEGORY_UPDATES',
  'CATEGORY_FORUMS',
]);

// A larger email goes to Gmail's upload address, which takes 35 MB (36,700,160 bytes in the API description). The JSON
// address is for small ones (#14033).
const GMAIL_JSON_SEND_MAX_BYTES = 3 * 1024 * 1024;
const GMAIL_UPLOAD_SEND_TIMEOUT_MS = 2 * 60_000;

/** The email as a multipart/related upload: the conversation id first, then the email itself. */
function gmailUploadBody(raw: Buffer, threadId: string | null | undefined): { contentType: string; body: Buffer } {
  const boundary = `ludy-${randomUUID()}`;
  const head =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(threadId ? { threadId } : {})}\r\n` +
    `--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`;
  return {
    contentType: `multipart/related; boundary=${boundary}`,
    body: Buffer.concat([Buffer.from(head, 'utf8'), raw, Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')]),
  };
}

export class LudyMailGmailConnector {
  readonly provider = 'gmail' as const;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly requestFn: MailboxRequestFn;
  private readonly egressOverrides: Partial<EgressOptions> | undefined;

  constructor(opts: {
    clientId: string;
    clientSecret: string;
    requestFn?: MailboxRequestFn;
    egressOverrides?: Partial<EgressOptions>;
  }) {
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    this.requestFn = opts.requestFn ?? guardedRequest;
    this.egressOverrides = opts.egressOverrides;
  }

  authorizeUrl(args: WebmailOAuthAuthorizeArgs): string {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: args.redirectUri,
      response_type: 'code',
      scope: LUDY_MAIL_GMAIL_SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      state: args.state,
      code_challenge: args.codeChallenge,
      code_challenge_method: 'S256',
    });
    const loginHint = args.loginHint?.trim();
    if (loginHint) params.set('login_hint', loginHint);
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  async exchangeCode(args: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<WebmailOAuthExchangeResult> {
    const form = new URLSearchParams({
      code: args.code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: args.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: args.codeVerifier,
    });
    const tokenRes = await providerOAuthJsonRequest<{
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    }>(
      'gmail',
      'https://oauth2.googleapis.com/token',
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
      throw new DomainError('OAUTH_EXCHANGE_FAILED', 503, 'Failed to exchange Google Gmail OAuth authorization code');
    }

    const rawScope = typeof tokenRes.data.scope === 'string' ? tokenRes.data.scope.trim() : '';
    const granted = new Set(rawScope ? rawScope.split(/\s+/).filter(Boolean) : []);
    const hasFull = granted.has('https://mail.google.com/');
    const hasModify = hasFull || granted.has('https://www.googleapis.com/auth/gmail.modify');
    const hasSend = hasFull || granted.has('https://www.googleapis.com/auth/gmail.send');
    if (!hasModify || !hasSend) {
      throw new DomainError(
        'MAILBOX_SCOPE_MISSING',
        422,
        'Gmail mailbox requires gmail.modify and gmail.send permissions',
      );
    }

    const profileRes = await providerOAuthJsonRequest<{ emailAddress?: string }>(
      'gmail',
      'https://gmail.googleapis.com/gmail/v1/users/me/profile',
      {
        method: 'GET',
        headers: { authorization: `Bearer ${tokenRes.data.access_token}` },
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    const emailAddress = extractBareEmail(profileRes.data?.emailAddress);
    if (profileRes.status < 200 || profileRes.status >= 300 || !emailAddress) {
      throw new DomainError('MAILBOX_PROFILE_FAILED', 503, 'Failed to read connected Gmail profile');
    }

    const expiresAt = tokenRes.data.expires_in
      ? new Date(Date.now() + Math.max(60, tokenRes.data.expires_in) * 1000).toISOString()
      : null;
    const scopes = (tokenRes.data.scope ?? LUDY_MAIL_GMAIL_SCOPES.join(' '))
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 32);

    return {
      emailAddress,
      displayName: emailAddress,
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
    });
    const res = await providerOAuthJsonRequest<{
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
    }>(
      'gmail',
      'https://oauth2.googleapis.com/token',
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
      // Keep invalid_client at 503 so an operator secret rotation never expires healthy mailboxes.
      const revoked = res.data?.error === 'invalid_grant' || res.data?.error === 'unauthorized_client';
      throw new DomainError('OAUTH_REFRESH_FAILED', revoked ? 401 : 503, 'Gmail token refresh failed');
    }
    const expiresAt = res.data.expires_in
      ? new Date(Date.now() + Math.max(60, res.data.expires_in) * 1000).toISOString()
      : null;
    const scopes = (res.data.scope ?? LUDY_MAIL_GMAIL_SCOPES.join(' '))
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

  async revokeOAuthToken(token: string): Promise<WebmailRevokeResult> {
    const form = new URLSearchParams({ token });
    let res: { status: number; data: Record<string, unknown> | null };
    try {
      res = await providerOAuthJsonRequest<Record<string, unknown>>(
        'gmail',
        'https://oauth2.googleapis.com/revoke',
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: Buffer.from(form.toString(), 'utf8'),
        },
        this.requestFn,
        this.egressOverrides,
        'Ludy-Mail/1',
      );
    } catch {
      return { revoked: false, permanent: false, reason: 'network_error' };
    }
    if (res.status >= 200 && res.status < 300) return { revoked: true };
    if (res.status === 400) return { revoked: false, permanent: true, reason: 'already_invalid' };
    return { revoked: false, permanent: false, reason: `http_${res.status}` };
  }

  async listFolders(accessToken: string): Promise<WebmailFolderSummary[]> {
    const res = await providerOAuthJsonRequest<{
      labels?: Array<{ id?: string; name?: string; type?: string }>;
    }>(
      'gmail',
      'https://gmail.googleapis.com/gmail/v1/users/me/labels',
      {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` },
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
    if (res.status < 200 || res.status >= 300) {
      throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Gmail label list failed (HTTP ${res.status})`);
    }
    const folders: WebmailFolderSummary[] = [
      { providerFolderId: 'ARCHIVE', name: 'Archive', kind: 'archive', sortOrder: 40 },
    ];
    let customSort = 100;
    for (const label of res.data?.labels ?? []) {
      if (!label.id || !label.name || GMAIL_IGNORED_LABELS.has(label.id)) continue;
      const sys = GMAIL_SYSTEM_FOLDER_MAP[label.id];
      if (sys) {
        folders.push({
          providerFolderId: label.id,
          name: sys.name,
          kind: sys.kind,
          sortOrder: sys.sortOrder,
        });
      } else if (label.type === 'user') {
        folders.push({
          providerFolderId: label.id,
          name: label.name.slice(0, 200),
          kind: 'custom',
          sortOrder: customSort,
        });
        customSort += 1;
      }
    }
    return folders.sort((a, b) => a.sortOrder - b.sortOrder);
  }

  async sendRaw(args: {
    accessToken: string;
    rawRfc822: string;
    providerThreadId?: string | null;
  }): Promise<WebmailRawSendResult> {
    const raw = Buffer.from(args.rawRfc822, 'utf8');
    const large = raw.byteLength > GMAIL_JSON_SEND_MAX_BYTES;
    const { contentType, body } = large
      ? gmailUploadBody(raw, args.providerThreadId)
      : {
          contentType: 'application/json',
          body: Buffer.from(
            JSON.stringify({
              raw: raw.toString('base64url'),
              ...(args.providerThreadId ? { threadId: args.providerThreadId } : {}),
            }),
            'utf8',
          ),
        };
    const res = await providerOAuthJsonRequest<{ id?: string; threadId?: string }>(
      'gmail',
      large
        ? 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart'
        : 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${args.accessToken}`,
          'content-type': contentType,
        },
        body,
      },
      this.requestFn,
      large ? { timeoutMs: GMAIL_UPLOAD_SEND_TIMEOUT_MS, ...this.egressOverrides } : this.egressOverrides,
      'Ludy-Mail/1',
    );
    if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
    if (res.status < 200 || res.status >= 300 || !res.data?.id) {
      // HTTP 4xx (except 408 Request Timeout) is a definite pre-delivery rejection by Gmail API;
      // 5xx, 408, or a 2xx response missing an id may have been accepted upstream and must stay ambiguous.
      const definite = res.status >= 400 && res.status < 500 && res.status !== 408;
      throw new DomainError('MAILBOX_SEND_FAILED', 503, `Gmail send failed (HTTP ${res.status})`, {
        definite,
        httpStatus: res.status,
      });
    }
    return {
      providerMessageId: res.data.id,
      providerThreadId: res.data.threadId ?? args.providerThreadId ?? null,
    };
  }

  private mapGmailFolders(labelIds: readonly string[]): string[] {
    // List system folders first (with TRASH/SPAM ahead of INBOX/SENT) so a message's primary folder_id
    // is never a custom label when a system folder is present, and trashed sent mail keeps Trash (#13995).
    const systemIds: string[] = [];
    const customIds: string[] = [];
    for (const id of labelIds) {
      if (GMAIL_SYSTEM_FOLDER_MAP[id]) {
        systemIds.push(id);
      } else if (!GMAIL_IGNORED_LABELS.has(id)) {
        customIds.push(id);
      }
    }
    const uniqueSystem = [...new Set(systemIds)].sort(
      (a, b) => (GMAIL_PRIMARY_FOLDER_PRIORITY[a] ?? 99) - (GMAIL_PRIMARY_FOLDER_PRIORITY[b] ?? 99),
    );
    const inSpamOrTrash = uniqueSystem.includes('SPAM') || uniqueSystem.includes('TRASH');
    // Omit custom labels while a message is in Spam or Trash so labelled spam/deleted mail does not
    // appear in All mail or label folders; Gmail keeps them and restores them when moved back.
    const folderIds = inSpamOrTrash ? uniqueSystem : [...uniqueSystem, ...new Set(customIds)];
    if (folderIds.length === 0) folderIds.push('ARCHIVE');
    return folderIds;
  }

  private async getMessageRaw(accessToken: string, providerMessageId: string): Promise<WebmailSyncedRawMessage | null> {
    let res: {
      status: number;
      data: {
        id?: string;
        threadId?: string;
        labelIds?: string[];
        internalDate?: string;
        raw?: string;
      } | null;
    };
    try {
      res = await providerOAuthJsonRequest<{
        id?: string;
        threadId?: string;
        labelIds?: string[];
        internalDate?: string;
        raw?: string;
      }>(
        'gmail',
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(providerMessageId)}?format=raw`,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${accessToken}` },
        },
        this.requestFn,
        {
          timeoutMs: 25_000,
          // Gmail raw MIME JSON embeds base64url (~1.34x raw size); cap at 36 MiB (~25 MiB MIME) so valid attachments succeed.
          maxBytes: 36 * 1024 * 1024,
          overLimit: 'fail',
          ...this.egressOverrides,
        },
        'Ludy-Mail/1',
      );
    } catch (error) {
      if (error instanceof EgressError && error.code === 'too_large') {
        console.warn(`[mail-gmail] skipping oversized message ${providerMessageId.slice(0, 16)} (>36 MiB JSON)`);
        return null;
      }
      throw error;
    }
    if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300 || !res.data?.id || !res.data.raw) {
      throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Gmail message fetch failed (HTTP ${res.status})`);
    }
    const labelIds = Array.isArray(res.data.labelIds) ? res.data.labelIds : [];
    if (labelIds.includes('DRAFT')) {
      return null;
    }
    const internalMs = res.data.internalDate && /^\d+$/.test(res.data.internalDate) ? Number(res.data.internalDate) : null;
    const isSent = labelIds.includes('SENT');
    return {
      providerMessageId: res.data.id,
      providerThreadId: res.data.threadId ?? res.data.id,
      providerFolderIds: this.mapGmailFolders(labelIds),
      rawRfc822: Buffer.from(res.data.raw, 'base64url'),
      isRead: !labelIds.includes('UNREAD'),
      isFlagged: labelIds.includes('STARRED'),
      isImportant: labelIds.includes('IMPORTANT'),
      labels: labelIds.filter((l) => !GMAIL_IGNORED_LABELS.has(l)).slice(0, 50),
      internalDate: internalMs !== null ? new Date(internalMs).toISOString() : null,
      direction: isSent ? 'outbound' : 'inbound',
    };
  }

  private async getMessageLabels(accessToken: string, providerMessageId: string): Promise<string[] | null> {
    const res = await providerOAuthJsonRequest<{
      id?: string;
      labelIds?: string[];
    }>(
      'gmail',
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(providerMessageId)}?format=minimal&fields=id,labelIds`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` },
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300) {
      throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Gmail message metadata fetch failed (HTTP ${res.status})`);
    }
    return Array.isArray(res.data?.labelIds) ? res.data.labelIds : [];
  }

  async syncIncremental(
    accessToken: string,
    cursor: string | null,
    opts?: { maxMessages?: number; maxRawBytes?: number },
  ): Promise<WebmailSyncBatchResult> {
    const MAX_CURSOR_BYTES = 65536;
    const maxMessages = Math.min(Math.max(opts?.maxMessages ?? 50, 1), 100);
    const maxRawBytes =
      opts?.maxRawBytes !== undefined && Number.isFinite(opts.maxRawBytes) && opts.maxRawBytes > 0
        ? Math.floor(opts.maxRawBytes)
        : null;
    const folders = await this.listFolders(accessToken);

    interface GmailStructuredCursor {
      mode?: 'initial' | 'history';
      historyId: string;
      pendingIds?: string[];
      pageToken?: string;
      listPageToken?: string;
      includeSpamTrash?: boolean;
      targetHistoryId?: string;
    }

    let parsedCursor: GmailStructuredCursor | null = null;
    if (cursor) {
      if (/^\d+$/.test(cursor)) {
        parsedCursor = { mode: 'history', historyId: cursor };
      } else {
        try {
          const obj = JSON.parse(cursor) as Partial<GmailStructuredCursor>;
          if (obj && typeof obj === 'object' && typeof obj.historyId === 'string' && /^\d+$/.test(obj.historyId)) {
            parsedCursor = {
              mode: obj.mode === 'initial' ? 'initial' : 'history',
              historyId: obj.historyId,
              ...(Array.isArray(obj.pendingIds) ? { pendingIds: obj.pendingIds.filter((x): x is string => typeof x === 'string') } : {}),
              ...(typeof obj.pageToken === 'string' && obj.pageToken.length > 0 ? { pageToken: obj.pageToken } : {}),
              ...(typeof obj.listPageToken === 'string' && obj.listPageToken.length > 0 ? { listPageToken: obj.listPageToken } : {}),
              ...(obj.mode === 'initial' && obj.includeSpamTrash === true ? { includeSpamTrash: true } : {}),
              ...(typeof obj.targetHistoryId === 'string' && /^\d+$/.test(obj.targetHistoryId) ? { targetHistoryId: obj.targetHistoryId } : {}),
            };
          }
        } catch {
          parsedCursor = null;
        }
      }
    }

    // Drain any buffered pendingIds from a prior capped pass before advancing historyId or list pagination.
    if (parsedCursor?.pendingIds && parsedCursor.pendingIds.length > 0) {
      const batchIds = parsedCursor.pendingIds.slice(0, maxMessages);
      let remainingIds = parsedCursor.pendingIds.slice(maxMessages);
      const upserts: WebmailSyncedRawMessage[] = [];
      let rawBytes = 0;
      for (let i = 0; i < batchIds.length; i += 1) {
        const id = batchIds[i]!;
        const fetched = await this.getMessageRaw(accessToken, id);
        if (fetched) {
          const msgBytes = fetched.rawRfc822.byteLength;
          if (maxRawBytes !== null && upserts.length > 0 && rawBytes + msgBytes > maxRawBytes) {
            remainingIds = [...batchIds.slice(i), ...remainingIds];
            break;
          }
          upserts.push(fetched);
          rawBytes += msgBytes;
          if (maxRawBytes !== null && rawBytes >= maxRawBytes && i + 1 < batchIds.length) {
            remainingIds = [...batchIds.slice(i + 1), ...remainingIds];
            break;
          }
        }
      }
      let resumedCursor: string;
      if (remainingIds.length > 0) {
        resumedCursor = JSON.stringify({
          ...(parsedCursor.mode === 'initial' ? { mode: 'initial' as const } : {}),
          historyId: parsedCursor.historyId,
          pendingIds: remainingIds,
          ...(parsedCursor.pageToken ? { pageToken: parsedCursor.pageToken } : {}),
          ...(parsedCursor.listPageToken ? { listPageToken: parsedCursor.listPageToken } : {}),
          ...(parsedCursor.mode === 'initial' && parsedCursor.includeSpamTrash ? { includeSpamTrash: true } : {}),
          ...(parsedCursor.targetHistoryId ? { targetHistoryId: parsedCursor.targetHistoryId } : {}),
        });
      } else if (parsedCursor.mode === 'initial' && parsedCursor.listPageToken) {
        resumedCursor = JSON.stringify({
          mode: 'initial' as const,
          historyId: parsedCursor.historyId,
          listPageToken: parsedCursor.listPageToken,
          ...(parsedCursor.includeSpamTrash ? { includeSpamTrash: true } : {}),
        });
      } else if (parsedCursor.pageToken) {
        resumedCursor = JSON.stringify({
          historyId: parsedCursor.historyId,
          pageToken: parsedCursor.pageToken,
          ...(parsedCursor.targetHistoryId ? { targetHistoryId: parsedCursor.targetHistoryId } : {}),
        });
      } else {
        resumedCursor = parsedCursor.targetHistoryId ?? parsedCursor.historyId;
      }
      return {
        folders,
        upserts,
        deletedProviderMessageIds: [],
        flagUpdates: [],
        nextCursor: resumedCursor.length <= MAX_CURSOR_BYTES ? resumedCursor : parsedCursor.historyId,
      };
    }

    const addedIds = new Set<string>();
    const deletedIds = new Set<string>();
    const labelChangedIds = new Set<string>();
    const removedLabels = new Map<string, Set<string>>();
    const flagUpdatesMap = new Map<string, WebmailFlagUpdate>();
    let latestHistoryId: string | null = parsedCursor?.targetHistoryId ?? null;
    let remainingPageToken: string | undefined;
    let remainingListPageToken: string | undefined;
    let includeSpamTrashInInitialList = false;
    let needsFullSync = !parsedCursor || parsedCursor.mode === 'initial';

    if (!needsFullSync && parsedCursor) {
      let pageToken: string | undefined = parsedCursor.pageToken;
      for (let page = 0; page < 10; page += 1) {
        const params = new URLSearchParams({
          startHistoryId: parsedCursor.historyId,
          maxResults: '100',
        });
        params.append('historyTypes', 'messageAdded');
        params.append('historyTypes', 'messageDeleted');
        params.append('historyTypes', 'labelAdded');
        params.append('historyTypes', 'labelRemoved');
        if (pageToken) params.set('pageToken', pageToken);

        const histRes = await providerOAuthJsonRequest<{
          historyId?: string;
          nextPageToken?: string;
          history?: Array<{
            messagesAdded?: Array<{ message?: { id?: string; labelIds?: string[] } }>;
            messagesDeleted?: Array<{ message?: { id?: string } }>;
            labelsAdded?: Array<{ message?: { id?: string; labelIds?: string[] }; labelIds?: string[] }>;
            labelsRemoved?: Array<{ message?: { id?: string; labelIds?: string[] }; labelIds?: string[] }>;
          }>;
        }>(
          'gmail',
          `https://gmail.googleapis.com/gmail/v1/users/me/history?${params.toString()}`,
          {
            method: 'GET',
            headers: { authorization: `Bearer ${accessToken}` },
          },
          this.requestFn,
          this.egressOverrides,
          'Ludy-Mail/1',
        );
        if (histRes.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
        if (histRes.status === 404) {
          needsFullSync = true;
          parsedCursor = null;
          break;
        }
        if (histRes.status < 200 || histRes.status >= 300) {
          throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Gmail history sync failed (HTTP ${histRes.status})`);
        }
        if (histRes.data?.historyId) latestHistoryId = String(histRes.data.historyId);
        for (const item of histRes.data?.history ?? []) {
          for (const added of item.messagesAdded ?? []) {
            if (added.message?.id) {
              if (Array.isArray(added.message.labelIds) && added.message.labelIds.includes('DRAFT')) {
                continue;
              }
              deletedIds.delete(added.message.id);
              addedIds.add(added.message.id);
            }
          }
          for (const deleted of item.messagesDeleted ?? []) {
            if (deleted.message?.id) {
              addedIds.delete(deleted.message.id);
              labelChangedIds.delete(deleted.message.id);
              deletedIds.add(deleted.message.id);
            }
          }
          for (const changed of [...(item.labelsAdded ?? []), ...(item.labelsRemoved ?? [])]) {
            const msgId = changed.message?.id;
            if (msgId) {
              if (Array.isArray(changed.message?.labelIds) && changed.message.labelIds.includes('DRAFT')) {
                continue;
              }
              // Gmail History API labelsAdded/labelsRemoved records often omit full labelIds on message;
              // record the message ID so we fetch authoritative current labelIds via format=minimal below.
              labelChangedIds.add(msgId);
            }
          }
          for (const changed of item.labelsRemoved ?? []) {
            const msgId = changed.message?.id;
            if (!msgId) continue;
            const removed = removedLabels.get(msgId) ?? new Set<string>();
            for (const label of changed.labelIds ?? []) {
              if (!GMAIL_IGNORED_LABELS.has(label)) removed.add(label);
            }
            removedLabels.set(msgId, removed);
          }
        }
        pageToken = histRes.data?.nextPageToken;
        if (!pageToken || addedIds.size >= maxMessages) {
          break;
        }
      }
      // Preserve pageToken whether the loop ended early (maxMessages) or hit the 10-page cap.
      if (!needsFullSync && pageToken) {
        remainingPageToken = pageToken;
      }
    }

    if (needsFullSync) {
      addedIds.clear();
      deletedIds.clear();
      labelChangedIds.clear();
      removedLabels.clear();
      flagUpdatesMap.clear();
      remainingPageToken = undefined;

      // Keep the baseline historyId from the start of the initial 14-day backfill so incremental
      // history sync afterwards catches any changes that arrived while paginating initial pages.
      let baselineHistoryId = parsedCursor?.mode === 'initial' ? parsedCursor.historyId : null;
      if (!baselineHistoryId) {
        const profileRes = await providerOAuthJsonRequest<{ historyId?: string }>(
          'gmail',
          'https://gmail.googleapis.com/gmail/v1/users/me/profile',
          {
            method: 'GET',
            headers: { authorization: `Bearer ${accessToken}` },
          },
          this.requestFn,
          this.egressOverrides,
          'Ludy-Mail/1',
        );
        if (profileRes.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
        if (profileRes.status >= 200 && profileRes.status < 300 && profileRes.data?.historyId) {
          baselineHistoryId = String(profileRes.data.historyId);
        }
      }
      latestHistoryId = baselineHistoryId;

      // Include the last 14 days of Spam and Trash on new initial reads (and 404 full re-syncs).
      // If an older initial read without includeSpamTrash is already mid-pagination, keep the same
      // query parameter so its saved pageToken finishes cleanly without changing pagination (#13995).
      const isLegacyInitialResume =
        parsedCursor?.mode === 'initial' &&
        Boolean(parsedCursor.listPageToken) &&
        parsedCursor.includeSpamTrash !== true;
      includeSpamTrashInInitialList = !isLegacyInitialResume;

      const listParams = new URLSearchParams({
        maxResults: String(maxMessages),
        q: 'newer_than:14d -in:drafts',
      });
      if (includeSpamTrashInInitialList) {
        listParams.set('includeSpamTrash', 'true');
      }
      if (parsedCursor?.mode === 'initial' && parsedCursor.listPageToken) {
        listParams.set('pageToken', parsedCursor.listPageToken);
      }

      const listRes = await providerOAuthJsonRequest<{
        messages?: Array<{ id?: string }>;
        nextPageToken?: string;
      }>(
        'gmail',
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?${listParams.toString()}`,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${accessToken}` },
        },
        this.requestFn,
        this.egressOverrides,
        'Ludy-Mail/1',
      );
      if (listRes.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
      if (listRes.status < 200 || listRes.status >= 300) {
        throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Gmail message list failed (HTTP ${listRes.status})`);
      }
      for (const m of listRes.data?.messages ?? []) {
        if (m.id) addedIds.add(m.id);
      }
      if (typeof listRes.data?.nextPageToken === 'string' && listRes.data.nextPageToken.length > 0) {
        remainingListPageToken = listRes.data.nextPageToken;
      }
    }

    const allAddedIds = [...addedIds];
    const fetchIds = allAddedIds.slice(0, maxMessages);
    let overflowIds = allAddedIds.slice(maxMessages);
    const fetchedIdSet = new Set<string>();
    const upserts: WebmailSyncedRawMessage[] = [];
    let rawBytes = 0;
    for (let i = 0; i < fetchIds.length; i += 1) {
      const id = fetchIds[i]!;
      const fetched = await this.getMessageRaw(accessToken, id);
      if (fetched) {
        const msgBytes = fetched.rawRfc822.byteLength;
        if (maxRawBytes !== null && upserts.length > 0 && rawBytes + msgBytes > maxRawBytes) {
          overflowIds = [...fetchIds.slice(i), ...overflowIds];
          break;
        }
        fetchedIdSet.add(id);
        upserts.push(fetched);
        rawBytes += msgBytes;
        if (maxRawBytes !== null && rawBytes >= maxRawBytes && i + 1 < fetchIds.length) {
          overflowIds = [...fetchIds.slice(i + 1), ...overflowIds];
          break;
        }
      } else {
        fetchedIdSet.add(id);
      }
    }

    // Resolve authoritative current labels for messages touched by labelsAdded/labelsRemoved
    // (skipping ones we already fetched in full or deleted in this pass, and ignoring DRAFT messages).
    for (const msgId of labelChangedIds) {
      if (fetchedIdSet.has(msgId) || deletedIds.has(msgId)) continue;
      const currentLabels = await this.getMessageLabels(accessToken, msgId);
      if (currentLabels && !currentLabels.includes('DRAFT')) {
        flagUpdatesMap.set(msgId, {
          providerMessageId: msgId,
          isRead: !currentLabels.includes('UNREAD'),
          isFlagged: currentLabels.includes('STARRED'),
          labels: currentLabels.filter((l) => !GMAIL_IGNORED_LABELS.has(l)).slice(0, 50),
          providerFolderIds: this.mapGmailFolders(currentLabels),
          removedProviderFolderIds: [...(removedLabels.get(msgId) ?? [])].slice(0, 50),
        });
      }
    }

    let finalCursor: string | null = latestHistoryId ?? parsedCursor?.historyId ?? cursor;
    if (needsFullSync && latestHistoryId && (overflowIds.length > 0 || remainingListPageToken)) {
      const structured: GmailStructuredCursor = {
        mode: 'initial',
        historyId: latestHistoryId,
        ...(overflowIds.length > 0 ? { pendingIds: overflowIds } : {}),
        ...(remainingListPageToken ? { listPageToken: remainingListPageToken } : {}),
        ...(includeSpamTrashInInitialList ? { includeSpamTrash: true } : {}),
      };
      const serialized = JSON.stringify(structured);
      finalCursor = serialized.length <= MAX_CURSOR_BYTES ? serialized : cursor;
    } else if (!needsFullSync && parsedCursor && (overflowIds.length > 0 || remainingPageToken)) {
      const structured: GmailStructuredCursor = {
        mode: 'history',
        historyId: parsedCursor.historyId,
        ...(overflowIds.length > 0 ? { pendingIds: overflowIds } : {}),
        ...(remainingPageToken ? { pageToken: remainingPageToken } : {}),
        ...(latestHistoryId ? { targetHistoryId: latestHistoryId } : {}),
      };
      const serialized = JSON.stringify(structured);
      // If structured cursor overflows 65536 bytes, keep previous historyId so no messages are ever skipped.
      finalCursor = serialized.length <= MAX_CURSOR_BYTES ? serialized : parsedCursor.historyId;
    }

    return {
      folders,
      upserts,
      deletedProviderMessageIds: [...deletedIds],
      flagUpdates: [...flagUpdatesMap.values()],
      nextCursor: finalCursor,
    };
  }

  async findSentByRfcMessageId(accessToken: string, rfcMessageId: string): Promise<WebmailSentLookupResult> {
    const cleaned = rfcMessageId.trim().replace(/^<|>$/g, '');
    if (!cleaned || /[\r\n\s"']/.test(cleaned)) {
      return { kind: 'not_found' };
    }
    const q = `rfc822msgid:${cleaned}`;
    const res = await providerOAuthJsonRequest<{
      messages?: Array<{ id?: string; threadId?: string }>;
    }>(
      'gmail',
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(q)}&maxResults=1`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` },
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
    if (res.status < 200 || res.status >= 300) {
      throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Gmail sent lookup failed (HTTP ${res.status})`);
    }
    const hit = res.data?.messages?.[0];
    if (!hit?.id) return { kind: 'not_found' };
    return {
      kind: 'found',
      providerMessageId: hit.id,
      providerThreadId: hit.threadId ?? null,
    };
  }

  /**
   * Pushes read/unread, star/unstar, and folder/label move changes to Gmail (#13642).
   * Uses `threads.modify` when the thread ID is native to Gmail, falling back to per-message
   * `messages.modify` otherwise. Treats 404 (deleted upstream) as an idempotent no-op.
   */
  async applyThreadChanges(
    accessToken: string,
    request: WebmailWritebackRequest,
  ): Promise<WebmailWritebackResult> {
    const moveTo = request.moveTo ?? null;
    const flagOnlyAdd = new Set<string>();
    const flagOnlyRemove = new Set<string>();
    if (request.isFlagged === true) flagOnlyAdd.add('STARRED');
    else if (request.isFlagged === false) flagOnlyRemove.add('STARRED');

    const baseAddSet = new Set<string>(flagOnlyAdd);
    const baseRemoveSet = new Set<string>(flagOnlyRemove);
    if (request.isRead === true) {
      baseRemoveSet.add('UNREAD');
    } else if (request.isRead === false) {
      baseAddSet.add('UNREAD');
    }

    const moveAddSet = new Set<string>(baseAddSet);
    const moveRemoveSet = new Set<string>(baseRemoveSet);
    const moveOnlyAddSet = new Set<string>(flagOnlyAdd);
    const moveOnlyRemoveSet = new Set<string>(flagOnlyRemove);
    if (moveTo) {
      const addMoveLabels = (add: Set<string>, rem: Set<string>) => {
        if (moveTo.folderKind === 'inbox') {
          add.add('INBOX');
          rem.add('SPAM');
          rem.add('TRASH');
        } else if (moveTo.folderKind === 'archive') {
          rem.add('INBOX');
          rem.add('SPAM');
          rem.add('TRASH');
        } else if (moveTo.folderKind === 'spam') {
          add.add('SPAM');
          rem.add('INBOX');
          rem.add('TRASH');
        } else if (moveTo.folderKind === 'trash') {
          add.add('TRASH');
          rem.add('INBOX');
          rem.add('SPAM');
        } else if (moveTo.folderKind === 'custom' && moveTo.providerFolderId !== 'ARCHIVE') {
          add.add(moveTo.providerFolderId);
          rem.add('INBOX');
          rem.add('SPAM');
          rem.add('TRASH');
        }
        for (const pfid of moveTo.removeProviderFolderIds ?? []) {
          if (pfid !== moveTo.providerFolderId && !GMAIL_IGNORED_LABELS.has(pfid)) {
            rem.add(pfid);
          }
        }
        for (const msg of request.messages) {
          if (
            msg.folderKind === 'custom' &&
            msg.providerFolderId !== moveTo.providerFolderId &&
            !GMAIL_IGNORED_LABELS.has(msg.providerFolderId)
          ) {
            rem.add(msg.providerFolderId);
          }
        }
      };
      addMoveLabels(moveAddSet, moveRemoveSet);
      addMoveLabels(moveOnlyAddSet, moveOnlyRemoveSet);
    }

    for (const label of flagOnlyAdd) flagOnlyRemove.delete(label);
    for (const label of baseAddSet) baseRemoveSet.delete(label);
    for (const label of moveAddSet) moveRemoveSet.delete(label);
    for (const label of moveOnlyAddSet) moveOnlyRemoveSet.delete(label);

    const callModify = async (
      url: string,
      label: string,
      addLabelIds: string[],
      removeLabelIds: string[],
    ): Promise<boolean> => {
      if (addLabelIds.length === 0 && removeLabelIds.length === 0) return true;
      const res = await providerOAuthJsonRequest<{
        id?: string;
        error?: { status?: string; errors?: Array<{ reason?: string }> };
      }>(
        'gmail',
        url,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
          },
          body: Buffer.from(JSON.stringify({ addLabelIds, removeLabelIds }), 'utf8'),
        },
        this.requestFn,
        this.egressOverrides,
        'Ludy-Mail/1',
      );
      if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
      if (res.status === 404) return false;
      if (res.status < 200 || res.status >= 300) {
        const reason = res.data?.error?.errors?.[0]?.reason ?? '';
        const retryable403 =
          res.status === 403 &&
          (reason === '' ||
            reason === 'rateLimitExceeded' ||
            reason === 'userRateLimitExceeded' ||
            reason === 'quotaExceeded' ||
            reason === 'dailyLimitExceeded' ||
            reason === 'backendError');
        const permanent =
          res.status >= 400 &&
          res.status < 500 &&
          res.status !== 408 &&
          res.status !== 429 &&
          !retryable403;
        throw new DomainError('MAILBOX_WRITEBACK_FAILED', 503, `Gmail ${label} modify failed (HTTP ${res.status})`, {
          permanent,
          httpStatus: res.status,
        });
      }
      return true;
    };

    const movedMessages: WebmailWritebackMovedMessage[] = [];
    const flagAdd = [...flagOnlyAdd];
    const flagRemove = [...flagOnlyRemove];
    const baseAdd = [...baseAddSet];
    const baseRemove = [...baseRemoveSet];
    const moveAdd = [...moveAddSet];
    const moveRemove = [...moveRemoveSet];
    const moveOnlyAdd = [...moveOnlyAddSet];
    const moveOnlyRemove = [...moveOnlyRemoveSet];

    // Only pure flag updates (no move, no read) use threads.modify: read and move changes always
    // use per-message modify so unseen replies arriving after the user's action are never touched (#13642).
    if (!moveTo && request.isRead == null) {
      if (flagAdd.length === 0 && flagRemove.length === 0) {
        return { movedMessages: [] };
      }
      const canUseThreadModify =
        request.providerThreadId.length > 0 &&
        !request.providerThreadId.includes(':') &&
        !request.providerThreadId.startsWith('draft-');
      if (canUseThreadModify) {
        await callModify(
          `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(request.providerThreadId)}/modify`,
          'thread',
          flagAdd,
          flagRemove,
        );
        return { movedMessages };
      }
      for (const msg of request.messages) {
        if (!msg.providerMessageId) continue;
        await callModify(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msg.providerMessageId)}/modify`,
          'message',
          flagAdd,
          flagRemove,
        );
      }
      return { movedMessages };
    }

    for (const msg of request.messages) {
      if (!msg.providerMessageId) continue;
      const shouldMove =
        moveTo !== null &&
        msg.eligibleForMove !== false &&
        (msg.folderKind !== 'sent' || moveTo.folderKind === 'trash' || moveTo.folderKind === 'spam');
      const shouldApplyRead = request.isRead != null && msg.eligibleForRead !== false;
      const addIds = shouldMove
        ? shouldApplyRead
          ? moveAdd
          : moveOnlyAdd
        : shouldApplyRead
          ? baseAdd
          : flagAdd;
      const removeIds = shouldMove
        ? shouldApplyRead
          ? moveRemove
          : moveOnlyRemove
        : shouldApplyRead
          ? baseRemove
          : flagRemove;
      const ok = await callModify(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msg.providerMessageId)}/modify`,
        'message',
        addIds,
        removeIds,
      );
      if (ok && shouldMove) {
        movedMessages.push({ messageId: msg.messageId });
      }
    }
    return { movedMessages };
  }
}
