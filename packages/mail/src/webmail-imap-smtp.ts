// SPDX-License-Identifier: AGPL-3.0-only
// Hardened IMAP (IMAPS 993) and SMTP (SMTPS 465 / STARTTLS 587) connector for Ludy Mail (#13414, ADR-0071).
//
// Security invariants:
// - Every TCP/TLS connection goes strictly through @ludy/kernel-runtime `guardedTlsConnect`:
//   DNS-pinned public IP check across all resolver answers, TLS 1.2+, rejectUnauthorized: true, SNI servername,
//   and ports restricted to {993, 465, 587} (cleartext IMAP 143 and unencrypted SMTP 25 are refused).
// - All protocol inputs (usernames, addresses, folder names) reject CR/LF/NUL control characters.
// - Every socket read enforces bounded per-operation and overall ceilings plus a line-buffer byte cap.
import type tls from 'node:tls';
import { DomainError, EgressError, guardedTlsConnect, type GuardedTlsOptions } from '@ludy/kernel-runtime';
import type {
  WebmailFlagUpdate,
  WebmailFolderKind,
  WebmailFolderSummary,
  WebmailFolderSyncState,
  WebmailImapSmtpConfig,
  WebmailImapSmtpSecret,
  WebmailRawSendInput,
  WebmailRawSendResult,
  WebmailSentLookupResult,
  WebmailSyncedRawMessage,
  WebmailWritebackMovedMessage,
  WebmailWritebackRequest,
  WebmailWritebackResult,
} from './webmail-types.ts';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MESSAGE_TIMEOUT_MS = 30_000;
const DEFAULT_SYNC_CEILING_MS = 120_000;
// A large email needs longer than the defaults to reach a small server (#14033).
const SLOW_UPLOAD_BYTES_PER_SECOND = 400 * 1024;
const uploadTimeMs = (bytes: number) => Math.ceil(bytes / SLOW_UPLOAD_BYTES_PER_SECOND) * 1000;
// Saving the copy of a sent email (#13942) holds the send worker, so it gets a shorter ceiling.
const SENT_COPY_CEILING_MS = 60_000;
// Cap extra wall-clock time added for slow large SMTP uploads above messageTimeoutMs (#14073).
const MAX_SEND_EXTRA_UPLOAD_MS = 3 * 60_000;
const DEFAULT_SENT_COPY_RECHECK_MS = 2_000;
const MAX_SENT_FOLDERS_CHECKED = 3;
const MAX_LINE_BYTES = 65_536;
const MAX_LITERAL_BYTES = 25 * 1024 * 1024;
const MAX_LIST_FOLDERS = 200;
// 4,000 max-width 32-bit UIDs (10 digits + space) fit in ~44 KiB, well under MAX_LINE_BYTES (65,536).
// Cap sequential windowed searches at 16 round-trips (64,000 UIDs) to stay well within the sync budget;
// larger folders (up to MAX_SEARCH_UIDS) use a single streaming `UID SEARCH ALL` parsed by readSearchTagged.
const UID_SEARCH_CHUNK_SIZE = 4_000;
const MAX_WINDOWED_SEARCH_CHUNKS = 16;
const MAX_SEARCH_UIDS = 512_000;
const MAX_SEARCH_LINE_BYTES = 4 * 1024 * 1024;
// Bound each CONDSTORE CHANGEDSINCE UID FETCH to <= 500 UIDs and <= 4,000 sequence-set chars so even if
// every UID in the chunk changed flags, the response stays safely below readImapTagged's 1,000-line cap
// and RFC 2683's ~8 KiB command-line guidance.
const CONDSTORE_FLAG_SWEEP_CHUNK_SIZE = 500;
const MAX_CONDSTORE_CHUNKS_PER_PASS = 50;
const MAX_IMAP_SEQSET_CHARS = 4_000;

export interface UidSequenceChunk {
  seqSet: string;
  maxUid: number;
}

export type GuardedTlsConnectFn = typeof guardedTlsConnect;

export interface ImapFolderPriorState {
  uidvalidity: number | null;
  uidnext: number | null;
  highestmodseq: string | null;
  knownUids: readonly number[];
  flagSweepOffset?: number;
  condstoreAfterUid?: number;
  condstoreTargetModseq?: string | null;
  /** True only when the folder's saved highestmodseq was established in CONDSTORE mode (or after a full sweep). */
  condstoreSynced?: boolean | undefined;
  /** True only when an interrupted multi-pass sweep was a full (non-CHANGEDSINCE) CONDSTORE baseline sweep. */
  condstoreFullSweep?: boolean | undefined;
}

export interface ImapFolderSyncOptions {
  maxMessages?: number;
  maxRawBytes?: number;
  isSentFolder?: boolean;
  isCustomFolder?: boolean;
  syncCeilingMs?: number;
}

export interface ImapFolderSyncResult {
  state: WebmailFolderSyncState;
  upserts: WebmailSyncedRawMessage[];
  deletedUids: number[];
  flagUpdates: WebmailFlagUpdate[];
  nextFlagSweepOffset: number;
  nextCondstoreAfterUid: number;
  nextCondstoreTargetModseq: string | null;
  /** Present when returned by the connector: true once CONDSTORE baseline is complete for this folder. */
  condstoreSynced?: boolean;
  /** Present when returned by the connector: true while a full (non-CHANGEDSINCE) CONDSTORE baseline sweep is partial. */
  nextCondstoreFullSweep?: boolean;
  hasMore: boolean;
}

export interface ImapSyncSession {
  listFoldersDetailed(options?: { deadlineMs?: number }): Promise<{
    folders: WebmailFolderSummary[];
    foldersComplete: boolean;
  }>;
  syncFolder(
    folderName: string,
    priorState: ImapFolderPriorState,
    opts?: ImapFolderSyncOptions,
  ): Promise<ImapFolderSyncResult>;
  applyThreadChanges(
    request: WebmailWritebackRequest,
    opts?: { deadlineMs?: number },
  ): Promise<WebmailWritebackResult>;
  close(): Promise<void>;
}

interface ActiveImapConnection {
  socket: tls.TLSSocket;
  reader: LineSocketReader;
  nextTag: () => string;
  supportsSpecialUse: boolean;
  supportsCondstore: boolean;
  supportsMove: boolean;
  supportsUidPlus: boolean;
}

export interface ImapSmtpConnectorOptions {
  /** Per-operation timeout in ms for connect and control/search/flag commands (default 15,000 ms). */
  timeoutMs?: number;
  /** Per-message timeout in ms for full BODY.PEEK[] downloads and SMTP DATA transmits (default 30,000 ms). */
  messageTimeoutMs?: number;
  /** Overall wall-clock ceiling in ms for a single syncFolder or sendRaw session (default 120,000 ms; sendRaw extends up to +180,000 ms for payloads > 400 KiB). */
  syncCeilingMs?: number;
  /** Wait before looking a second time for a copy the server files itself (default 2,000 ms). */
  sentCopyRecheckMs?: number;
  connectFn?: GuardedTlsConnectFn;
  // Tests only: forwarded to guardedTlsConnect (e.g. test resolver, anyPort, test CA).
  tlsTestOverrides?: Pick<GuardedTlsOptions, 'resolve' | 'allowed' | 'anyPort' | 'tlsOptions'>;
}

/**
 * Compresses an ascending list of positive IMAP UIDs into compact `start:end` sequence-set chunks,
 * each containing at most `maxUids` UIDs and at most `maxChars` characters, along with its highest UID.
 */
function buildUidSequenceChunkMeta(
  uids: readonly number[],
  maxUids = CONDSTORE_FLAG_SWEEP_CHUNK_SIZE,
  maxChars = MAX_IMAP_SEQSET_CHARS,
): UidSequenceChunk[] {
  if (uids.length === 0) return [];
  const boundedMaxUids = Math.max(1, Math.floor(maxUids));
  const boundedMaxChars = Math.max(16, Math.floor(maxChars));
  const chunks: UidSequenceChunk[] = [];
  let tokens: string[] = [];
  let chars = 0;
  let chunkUids = 0;
  let chunkMaxUid = 0;
  let runStart: number | null = null;
  let runEnd: number | null = null;

  const flushChunk = () => {
    if (tokens.length > 0) {
      chunks.push({ seqSet: tokens.join(','), maxUid: chunkMaxUid });
      tokens = [];
      chars = 0;
      chunkUids = 0;
      chunkMaxUid = 0;
    }
  };

  const commitRun = () => {
    if (runStart === null || runEnd === null) return;
    const runLen = runEnd - runStart + 1;
    const token = runStart === runEnd ? String(runStart) : `${runStart}:${runEnd}`;
    const neededChars = tokens.length === 0 ? token.length : chars + 1 + token.length;
    if (tokens.length > 0 && (chunkUids + runLen > boundedMaxUids || neededChars > boundedMaxChars)) {
      flushChunk();
    }
    tokens.push(token);
    chars = tokens.length === 1 ? token.length : chars + 1 + token.length;
    chunkUids += runLen;
    if (runEnd > chunkMaxUid) chunkMaxUid = runEnd;
    runStart = null;
    runEnd = null;
  };

  for (const uid of uids) {
    if (!Number.isSafeInteger(uid) || uid <= 0) continue;
    if (runStart !== null && runEnd !== null) {
      if (uid === runEnd) continue;
      const currentRunLen = runEnd - runStart + 1;
      if (uid === runEnd + 1 && chunkUids + currentRunLen < boundedMaxUids) {
        runEnd = uid;
        continue;
      }
      commitRun();
      if (chunkUids >= boundedMaxUids) {
        flushChunk();
      }
    }
    runStart = uid;
    runEnd = uid;
  }
  commitRun();
  flushChunk();
  return chunks;
}

/**
 * Compresses an ascending list of positive IMAP UIDs into compact `start:end` sequence-set chunks,
 * each containing at most `maxUids` UIDs and at most `maxChars` characters.
 */
export function buildUidSequenceChunks(
  uids: readonly number[],
  maxUids = CONDSTORE_FLAG_SWEEP_CHUNK_SIZE,
  maxChars = MAX_IMAP_SEQSET_CHARS,
): string[] {
  return buildUidSequenceChunkMeta(uids, maxUids, maxChars).map((c) => c.seqSet);
}

const SMTP_LOCAL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const SMTP_DOMAIN_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

function assertNoControlChars(value: string, label: string): void {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new DomainError('MAILBOX_PROTOCOL_INVALID', 400, `${label} contains forbidden control characters`);
    }
  }
}

function assertSmtpEnvelopeAddress(value: string, label: string): string {
  assertNoControlChars(value, label);
  const trimmed = value.trim();
  if (
    trimmed.length < 3 ||
    trimmed.length > 254 ||
    trimmed !== value ||
    /[<>\s]/.test(trimmed)
  ) {
    throw new DomainError('MAILBOX_SEND_INVALID', 400, `${label} must be a valid bare email address`);
  }
  const at = trimmed.indexOf('@');
  if (at <= 0 || at !== trimmed.lastIndexOf('@') || at >= trimmed.length - 1) {
    throw new DomainError('MAILBOX_SEND_INVALID', 400, `${label} must be a valid bare email address`);
  }
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (!SMTP_LOCAL_RE.test(local) || !SMTP_DOMAIN_RE.test(domain)) {
    throw new DomainError('MAILBOX_SEND_INVALID', 400, `${label} must be a valid bare email address`);
  }
  return trimmed;
}

function isImapAuthError(error: unknown): boolean {
  return error instanceof DomainError && error.code === 'MAILBOX_AUTH_FAILED';
}

function isExamineRejectedError(error: unknown): boolean {
  return (
    error instanceof DomainError &&
    error.code === 'MAILBOX_SYNC_FAILED' &&
    typeof error.details === 'object' &&
    error.details !== null &&
    (error.details as { examineFailed?: unknown }).examineFailed === true
  );
}

function escapeImapQuoted(value: string): string {
  assertNoControlChars(value, 'IMAP argument');
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

class LineSocketReader {
  private readonly socket: tls.TLSSocket;
  private overallDeadline: number | null;
  private deadline: number;
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private error: Error | null = null;
  private waiter: (() => void) | null = null;

  constructor(socket: tls.TLSSocket, operationTimeoutMs: number, overallDeadline: number | null = null) {
    this.socket = socket;
    this.overallDeadline = overallDeadline;
    const opDeadline = Date.now() + operationTimeoutMs;
    this.deadline = overallDeadline !== null ? Math.min(opDeadline, overallDeadline) : opDeadline;
    this.socket.on('data', this.onData);
    this.socket.on('error', this.onError);
    this.socket.on('close', this.onClose);
  }

  setOverallDeadline(deadline: number | null): void {
    this.overallDeadline = deadline;
  }

  setOperationTimeout(ms: number): void {
    const opDeadline = Date.now() + ms;
    this.deadline = this.overallDeadline !== null ? Math.min(opDeadline, this.overallDeadline) : opDeadline;
  }

  isUsable(): boolean {
    const destroyed = Boolean((this.socket as { destroyed?: boolean }).destroyed);
    return !this.closed && this.error === null && !destroyed;
  }

  remainingOverallMs(): number | null {
    return this.overallDeadline !== null ? this.overallDeadline - Date.now() : null;
  }

  private wake() {
    const fn = this.waiter;
    this.waiter = null;
    fn?.();
  }

  private readonly onData = (chunk: Buffer) => {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > MAX_LITERAL_BYTES + MAX_LINE_BYTES) {
      this.error = new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'Mail server response exceeded buffer limit');
      this.socket.destroy();
    }
    this.wake();
  };

  private readonly onError = (err: Error) => {
    this.error = err;
    this.wake();
  };

  private readonly onClose = () => {
    this.closed = true;
    this.wake();
  };

  dispose(): void {
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('error', this.onError);
    this.socket.removeListener('close', this.onClose);
  }

  private async waitMore(): Promise<void> {
    if (this.error) throw this.error;
    if (this.closed) throw new DomainError('MAILBOX_CONNECTION_CLOSED', 503, 'Mail server closed connection unexpectedly');
    const left = this.deadline - Date.now();
    if (left <= 0) {
      this.socket.destroy();
      throw new EgressError('timeout', 'mail server timed out');
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        this.socket.destroy();
        reject(new EgressError('timeout', 'mail server timed out'));
      }, left);
      this.waiter = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  async nextLine(): Promise<string> {
    for (;;) {
      const nl = this.buffer.indexOf(0x0a);
      if (nl !== -1) {
        if (nl > MAX_LINE_BYTES) {
          throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'Mail server line exceeded size limit');
        }
        const end = nl > 0 && this.buffer[nl - 1] === 0x0d ? nl - 1 : nl;
        const line = this.buffer.subarray(0, end).toString('utf8');
        this.buffer = this.buffer.subarray(nl + 1);
        return line;
      }
      if (this.buffer.length > MAX_LINE_BYTES) {
        throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'Mail server line exceeded size limit');
      }
      await this.waitMore();
    }
  }

  async readBytes(byteCount: number): Promise<Uint8Array> {
    if (!Number.isInteger(byteCount) || byteCount < 0 || byteCount > MAX_LITERAL_BYTES) {
      throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'IMAP literal size exceeded limit');
    }
    while (this.buffer.length < byteCount) {
      await this.waitMore();
    }
    const out = Buffer.from(this.buffer.subarray(0, byteCount));
    this.buffer = this.buffer.subarray(byteCount);
    return out;
  }

  /**
   * Reads a tagged IMAP UID SEARCH response, streaming oversized `* SEARCH ...` lines
   * incrementally so folders whose servers ignore range bounds still parse safely without
   * overflowing the 65,536-byte line buffer. Non-SEARCH lines keep the strict MAX_LINE_BYTES cap.
   */
  async readSearchTagged(tag: string, targetUids: Set<number>): Promise<{ status: string; sawExpunge: boolean }> {
    const tagPrefix = `${tag} `;
    let sawExpunge = false;
    for (let i = 0; i < 1000; i += 1) {
      for (;;) {
        const nl = this.buffer.indexOf(0x0a);
        if (nl !== -1 && nl <= MAX_LINE_BYTES) {
          const end = nl > 0 && this.buffer[nl - 1] === 0x0d ? nl - 1 : nl;
          const line = this.buffer.subarray(0, end).toString('utf8');
          this.buffer = this.buffer.subarray(nl + 1);
          if (line.startsWith(tagPrefix)) {
            const rest = line.slice(tagPrefix.length);
            const status = rest.split(/\s+/, 1)[0]?.toUpperCase() ?? '';
            return { status, sawExpunge };
          }
          if (/^\*\s+\d+\s+EXPUNGE\b/i.test(line)) {
            sawExpunge = true;
            break;
          }
          const match = /^\* SEARCH(?:\s+(.*))?$/i.exec(line);
          if (match?.[1]) {
            for (const token of match[1].trim().split(/\s+/)) {
              if (/^\d+$/.test(token)) {
                const uid = Number(token);
                if (uid > 0) {
                  if (targetUids.size >= MAX_SEARCH_UIDS && !targetUids.has(uid)) {
                    throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'IMAP UID SEARCH exceeded message limit');
                  }
                  targetUids.add(uid);
                }
              }
            }
          }
          break;
        }
        if (nl > MAX_LINE_BYTES || this.buffer.length > MAX_LINE_BYTES) {
          const prefix = this.buffer.subarray(0, 9).toString('ascii').toUpperCase();
          if (prefix !== '* SEARCH ') {
            throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'Mail server line exceeded size limit');
          }
          this.buffer = this.buffer.subarray(9);
          let bytesConsumed = 9;
          let token = '';
          const flushToken = () => {
            if (!token) return;
            const uid = Number(token);
            token = '';
            if (uid > 0) {
              if (targetUids.size >= MAX_SEARCH_UIDS && !targetUids.has(uid)) {
                this.socket.destroy();
                throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'IMAP UID SEARCH exceeded message limit');
              }
              targetUids.add(uid);
            }
          };
          for (;;) {
            const lineEnd = this.buffer.indexOf(0x0a);
            const chunk = lineEnd !== -1 ? this.buffer.subarray(0, lineEnd) : this.buffer;
            bytesConsumed += chunk.length;
            if (bytesConsumed > MAX_SEARCH_LINE_BYTES) {
              this.socket.destroy();
              throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'IMAP SEARCH response exceeded byte limit');
            }
            for (let b = 0; b < chunk.length; b += 1) {
              const code = chunk[b]!;
              if (code >= 0x30 && code <= 0x39) {
                token += String.fromCharCode(code);
                if (token.length > 10) {
                  this.socket.destroy();
                  throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'IMAP SEARCH UID token exceeded limit');
                }
              } else if (code === 0x20 || code === 0x09 || code === 0x0d) {
                flushToken();
              } else {
                this.socket.destroy();
                throw new DomainError('MAILBOX_PROTOCOL_INVALID', 503, 'Malformed IMAP SEARCH response');
              }
            }
            if (lineEnd !== -1) {
              flushToken();
              this.buffer = this.buffer.subarray(lineEnd + 1);
              break;
            }
            this.buffer = Buffer.alloc(0);
            await this.waitMore();
          }
          break;
        }
        await this.waitMore();
      }
    }
    throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'IMAP server sent too many untagged lines');
  }
}

async function readImapTagged(
  reader: LineSocketReader,
  tag: string,
): Promise<{ status: string; untagged: string[]; taggedLine: string }> {
  const untagged: string[] = [];
  for (let i = 0; i < 1000; i += 1) {
    const line = await reader.nextLine();
    if (line.startsWith(`${tag} `)) {
      const rest = line.slice(tag.length + 1);
      const status = rest.split(/\s+/, 1)[0]?.toUpperCase() ?? '';
      return { status, untagged, taggedLine: rest };
    }
    untagged.push(line);
  }
  throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'IMAP server sent too many untagged lines');
}

function expandImapUidToken(raw: string, maxItems = 500): number[] | null {
  const out: number[] = [];
  for (const part of raw.split(',')) {
    const range = /^(\d+):(\d+)$/.exec(part);
    if (range?.[1] && range?.[2]) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a <= 0 || b <= 0) return null;
      const step = a <= b ? 1 : -1;
      for (let u = a; step > 0 ? u <= b : u >= b; u += step) {
        out.push(u);
        if (out.length > maxItems) return null;
      }
    } else if (/^\d+$/.test(part)) {
      const u = Number(part);
      if (!Number.isSafeInteger(u) || u <= 0) return null;
      out.push(u);
      if (out.length > maxItems) return null;
    } else {
      return null;
    }
  }
  return out;
}

function parseImapCopyUid(
  lines: readonly string[],
  srcUid: number,
): { uidvalidity: string; dstUid: number } | null {
  for (const line of lines) {
    const match = /\[COPYUID\s+(\d+)\s+([0-9:,]+)\s+([0-9:,]+)\]/i.exec(line);
    if (!match?.[1] || !match[2] || !match[3]) continue;
    const srcList = expandImapUidToken(match[2]);
    const dstList = expandImapUidToken(match[3]);
    if (!srcList || !dstList || srcList.length !== dstList.length) continue;
    const idx = srcList.indexOf(srcUid);
    if (idx >= 0 && dstList[idx] !== undefined) {
      return { uidvalidity: match[1], dstUid: dstList[idx]! };
    }
  }
  return null;
}

async function readSmtpResponse(reader: LineSocketReader): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  for (let i = 0; i < 100; i += 1) {
    const line = await reader.nextLine();
    const match = /^(\d{3})([ -])(.*)$/.exec(line);
    if (!match) {
      throw new DomainError('MAILBOX_PROTOCOL_INVALID', 503, 'Malformed SMTP server response');
    }
    lines.push(line);
    if (match[2] === ' ') {
      return { code: Number(match[1]), lines };
    }
  }
  throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'SMTP response exceeded max line count');
}

type ImapSystemFolderKind = Exclude<WebmailFolderKind, 'inbox' | 'custom'>;

const IMAP_KIND_SORT_ORDER: Record<ImapSystemFolderKind, number> = {
  sent: 20,
  drafts: 30,
  archive: 40,
  spam: 50,
  trash: 60,
};

// RFC 6154 special-use attributes. They win over the folder's name.
const IMAP_SPECIAL_USE_KINDS: ReadonlyMap<string, ImapSystemFolderKind> = new Map([
  ['\\sent', 'sent'],
  ['\\drafts', 'drafts'],
  ['\\archive', 'archive'],
  ['\\junk', 'spam'],
  ['\\trash', 'trash'],
]);

// RFC 6154 virtual/aggregate folder flags (e.g. [Gmail]/All Mail, [Gmail]/Starred, [Gmail]/Important).
// Syncing these as custom folders would duplicate messages across threads and trigger redundant triage (#13850).
const IMAP_VIRTUAL_FOLDER_FLAGS: ReadonlySet<string> = new Set(['\\all', '\\flagged', '\\important']);

// Names servers and mail programs give their system folders when they send no special-use attribute:
// lowercase, NFC, English and Vietnamese (both spellings of "xóa").
const IMAP_SYSTEM_FOLDER_NAMES: ReadonlyMap<string, ImapSystemFolderKind> = new Map(
  (
    [
      ['sent', ['sent', 'sent items', 'sent messages', 'sent mail', 'đã gửi', 'thư đã gửi', 'mục đã gửi']],
      ['drafts', ['drafts', 'draft', 'nháp', 'thư nháp', 'bản nháp']],
      ['archive', ['archive', 'archives', 'lưu trữ']],
      ['spam', ['spam', 'junk', 'junk e-mail', 'junk email', 'junk mail', 'bulk mail', 'thư rác']],
      [
        'trash',
        [
          'trash',
          'deleted items',
          'deleted messages',
          'thùng rác',
          'đã xóa',
          'đã xoá',
          'thư đã xóa',
          'thư đã xoá',
          'mục đã xóa',
          'mục đã xoá',
        ],
      ],
    ] satisfies Array<[ImapSystemFolderKind, string[]]>
  ).flatMap(([kind, names]) => names.map((name) => [name.normalize('NFC'), kind] as const)),
);

// The plain names most servers use themselves; the others are mostly folders a mail program added next to them.
const IMAP_USUAL_FOLDER_NAMES: ReadonlySet<string> = new Set([
  'sent',
  'sent items',
  'drafts',
  'archive',
  'spam',
  'junk',
  'trash',
  'deleted items',
]);

/** How sure a match is, lowest first: 0 special-use flag, 1 usual top-level name, 2 usual name under INBOX, 3 other. */
type ImapFolderMatch = { kind: WebmailFolderKind; rank: 0 | 1 | 2 | 3 };

/**
 * Decodes an IMAP folder name from modified UTF-7 (RFC 3501 section 5.1.3), for display and name matching only:
 * commands must keep the name exactly as the server gave it. A name that does not decode to clean text (invalid
 * base64, control or bidirectional characters, lone surrogates) is returned unchanged.
 */
export function decodeImapFolderName(wireName: string): string {
  let valid = true;
  const decoded = wireName.replace(/&([A-Za-z0-9+,]*)-/g, (_run, encoded: string) => {
    if (encoded === '') return '&';
    const bytes = Buffer.from(encoded.replace(/,/g, '/'), 'base64');
    if (bytes.length === 0 || bytes.length % 2 !== 0) {
      valid = false;
      return '';
    }
    return bytes.swap16().toString('utf16le');
  });
  return valid && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u.test(decoded) ? decoded : wireName;
}

function classifyImapFolder(
  flags: ReadonlySet<string>,
  name: string,
  delimiter: string | null,
): ImapFolderMatch {
  const fullName = name.trim().normalize('NFC').toLowerCase();
  if (fullName === 'inbox') return { kind: 'inbox', rank: 0 };
  for (const flag of flags) {
    const kind = IMAP_SPECIAL_USE_KINDS.get(flag);
    if (kind) return { kind, rank: 0 };
  }
  // Many hosts keep every folder under the inbox ("INBOX.Sent"). Only a direct child counts as a system folder.
  const inboxPrefix = delimiter ? `inbox${delimiter.toLowerCase()}` : null;
  const underInbox = inboxPrefix !== null && fullName.startsWith(inboxPrefix);
  const ownName = underInbox ? fullName.slice(inboxPrefix.length) : fullName;
  const kind = IMAP_SYSTEM_FOLDER_NAMES.get(ownName) ?? 'custom';
  if (!IMAP_USUAL_FOLDER_NAMES.has(ownName)) return { kind, rank: 3 };
  return { kind, rank: underInbox ? 2 : 1 };
}

function parseImapListLine(line: string): { flags: Set<string>; delimiter: string | null; name: string } | null {
  // The server is untrusted: the two branches of the quoted name must not overlap, or backtracking is exponential.
  const match = /^\* LIST \(([^)]*)\) (?:"(\\?.)?"|NIL) (?:"((?:\\.|[^"\\])*)"|([^\s"]\S*))$/i.exec(line);
  if (!match) return null;
  const unquote = (value: string) => value.replace(/\\(["\\])/g, '$1');
  const name = match[3] !== undefined ? unquote(match[3]) : (match[4] ?? '');
  // Reject unquoted IMAP literal length prefixes (e.g. `{12}` or `{12+}`) so the listing is treated as incomplete (#13850).
  if (!name || (match[3] === undefined && /^\{\d+\+?\}$/.test(name))) return null;
  return {
    flags: new Set((match[1] ?? '').toLowerCase().split(/\s+/).filter(Boolean)),
    delimiter: match[2] ? unquote(match[2]) : null,
    name,
  };
}

/**
 * Turns LIST answers into folders, surest match of each kind first. The sync worker reads only the first few
 * system folders, so a second "sent" or "spam" folder is sorted after every kind's first one, never before.
 */
const IMAP_SKIPPED_SUBTREE_KINDS: ReadonlySet<WebmailFolderKind> = new Set(['trash', 'spam', 'drafts']);

function buildImapFolderSummariesWithCompleteness(listLines: readonly string[]): {
  folders: WebmailFolderSummary[];
  foldersComplete: boolean;
} {
  const found: Array<ImapFolderMatch & { wireName: string; name: string }> = [];
  const skippedPrefixes: string[] = [];
  let foldersComplete = true;
  let listLineCount = 0;
  for (const line of listLines) {
    if (/^\* LIST\b/i.test(line)) listLineCount += 1;
    const parsed = parseImapListLine(line);
    if (!parsed) {
      if (/^\* LIST\b/i.test(line)) foldersComplete = false;
      continue;
    }
    const name = decodeImapFolderName(parsed.name);
    const cls = classifyImapFolder(parsed.flags, name, parsed.delimiter);
    // Track Trash/Spam/Drafts prefixes (including \Noselect parents) regardless of LIST order so
    // subfolders moved under Trash/Spam/Drafts are never imported as live user folders (#13850).
    if (parsed.delimiter && IMAP_SKIPPED_SUBTREE_KINDS.has(cls.kind)) {
      skippedPrefixes.push(`${parsed.name.toLowerCase()}${parsed.delimiter.toLowerCase()}`);
    }
    if (parsed.flags.has('\\noselect') || parsed.flags.has('\\nonexistent')) continue;
    if (cls.kind === 'custom' && [...parsed.flags].some((flag) => IMAP_VIRTUAL_FOLDER_FLAGS.has(flag))) {
      continue;
    }
    if (found.length >= MAX_LIST_FOLDERS) {
      foldersComplete = false;
      break;
    }
    found.push({ wireName: parsed.name, name, ...cls });
  }
  if (listLineCount === 0) foldersComplete = false;

  const visible =
    skippedPrefixes.length === 0
      ? found
      : found.filter((folder) => {
          if (folder.kind !== 'custom') return true;
          const wireLower = folder.wireName.toLowerCase();
          return !skippedPrefixes.some((prefix) => wireLower.startsWith(prefix));
        });

  const firstOfKind = new Map<WebmailFolderKind, (typeof visible)[number]>();
  for (const folder of visible) {
    const first = firstOfKind.get(folder.kind);
    if (!first || folder.rank < first.rank) firstOfKind.set(folder.kind, folder);
  }

  let customSort = 100;
  const folders = visible
    .map((folder) => {
      let sortOrder: number;
      if (folder.kind === 'custom') sortOrder = customSort++;
      else if (folder.kind === 'inbox') sortOrder = 10;
      else {
        const base = IMAP_KIND_SORT_ORDER[folder.kind];
        // Duplicates come after every first folder (10 to 60) and before custom folders (100 and up), sure ones first.
        const duplicateBase = folder.rank <= 1 ? 60 : 70;
        sortOrder = firstOfKind.get(folder.kind) === folder ? base : duplicateBase + base / 10;
      }
      return {
        providerFolderId: folder.wireName.slice(0, 256),
        name: folder.name.slice(0, 200),
        kind: folder.kind,
        sortOrder,
      };
    })
    .sort((a, b) => a.sortOrder - b.sortOrder);

  return {
    folders,
    foldersComplete: foldersComplete && folders.some((f) => f.kind === 'inbox'),
  };
}

function dotStuffSmtpBody(rawRfc822: string): string {
  if (rawRfc822.includes('\0')) {
    throw new DomainError('MAILBOX_SEND_INVALID', 400, 'SMTP message body contains NUL byte');
  }
  // Normalize all CR, LF, and CRLF sequences to canonical CRLF before dot-stuffing to prevent SMTP smuggling.
  const normalized = rawRfc822.replace(/\r\n|\r|\n/g, '\r\n');
  return normalized
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

function extractHeaderMessageId(rawRfc822: string): string | null {
  const normalized = rawRfc822.replace(/\r\n|\r|\n/g, '\r\n');
  const splitIdx = normalized.indexOf('\r\n\r\n');
  const headerBlock = splitIdx === -1 ? normalized : normalized.slice(0, splitIdx);
  const match = /(?:^|\r\n)Message-ID:\s*<([^>\r\n]+)>/i.exec(headerBlock);
  return match?.[1] ?? null;
}

/**
 * Conversation id of an email this mailbox sent. The send and the later sync of the Sent folder derive the same id, so
 * the synced copy stays in the conversation the email was written in (#13942).
 */
function sentThreadId(messageId: string | null): string | null {
  return messageId !== null && messageId.length <= 240 && !/\p{Cc}/u.test(messageId) ? `imap-msg:${messageId}` : null;
}

function sentThreadIdOfRaw(raw: Uint8Array): string | null {
  return sentThreadId(extractHeaderMessageId(Buffer.from(raw.subarray(0, MAX_LINE_BYTES)).toString('utf8')));
}

function buildOversizedMessageStub(headerBytes: Uint8Array | null, reportedSize: number | null): Uint8Array {
  const safeHeaders: string[] = [];
  if (headerBytes && headerBytes.byteLength > 0) {
    const rawHeaderText = Buffer.from(headerBytes.subarray(0, 65_536))
      .toString('utf8')
      .replace(/\r\n|\r|\n/g, '\r\n');
    const lines = rawHeaderText.split('\r\n');
    const unfolded: string[] = [];
    for (const line of lines) {
      if (line === '') break;
      if ((line.startsWith(' ') || line.startsWith('\t')) && unfolded.length > 0) {
        unfolded[unfolded.length - 1] = `${unfolded[unfolded.length - 1]} ${line.trim()}`;
      } else {
        unfolded.push(line);
      }
    }
    const ALLOWED_HEADERS = /^(from|to|cc|subject|date|message-id|in-reply-to|references):/i;
    for (const h of unfolded) {
      if (ALLOWED_HEADERS.test(h) && !h.includes('\0')) {
        safeHeaders.push(h.slice(0, 2000));
      }
    }
  }
  if (!safeHeaders.some((h) => /^subject:/i.test(h))) {
    safeHeaders.push('Subject: [Oversized message]');
  }
  safeHeaders.push('MIME-Version: 1.0');
  safeHeaders.push('Content-Type: text/plain; charset="utf-8"');
  const sizeLabel = reportedSize !== null ? ` (${reportedSize} bytes)` : '';
  const body = `[Message body omitted: exceeded 25 MiB IMAP sync size limit${sizeLabel}]`;
  return Buffer.from(`${safeHeaders.join('\r\n')}\r\n\r\n${body}`, 'utf8');
}

export class LudyMailImapSmtpConnector {
  readonly provider = 'imap_smtp' as const;
  private readonly timeoutMs: number;
  private readonly messageTimeoutMs: number;
  private readonly syncCeilingMs: number;
  private readonly sentCopyRecheckMs: number;
  private readonly connectFn: GuardedTlsConnectFn;
  private readonly tlsTestOverrides: ImapSmtpConnectorOptions['tlsTestOverrides'];

  constructor(options: ImapSmtpConnectorOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.messageTimeoutMs =
      options.messageTimeoutMs ??
      (options.timeoutMs !== undefined ? Math.max(options.timeoutMs, options.timeoutMs * 2) : DEFAULT_MESSAGE_TIMEOUT_MS);
    this.syncCeilingMs =
      options.syncCeilingMs ??
      (options.timeoutMs !== undefined ? Math.max(this.timeoutMs * 8, this.messageTimeoutMs * 2) : DEFAULT_SYNC_CEILING_MS);
    this.sentCopyRecheckMs = options.sentCopyRecheckMs ?? DEFAULT_SENT_COPY_RECHECK_MS;
    this.connectFn = options.connectFn ?? guardedTlsConnect;
    this.tlsTestOverrides = options.tlsTestOverrides;
  }

  private assertConfig(config: WebmailImapSmtpConfig): void {
    assertNoControlChars(config.imapHost, 'imapHost');
    assertNoControlChars(config.smtpHost, 'smtpHost');
    if (!this.tlsTestOverrides?.anyPort) {
      if (config.imapPort !== 993) {
        throw new DomainError('MAILBOX_PORT_BLOCKED', 400, 'IMAP requires implicit TLS on port 993');
      }
      if (config.smtpPort !== 465 && config.smtpPort !== 587) {
        throw new DomainError('MAILBOX_PORT_BLOCKED', 400, 'SMTP requires port 465 (SMTPS) or 587 (STARTTLS)');
      }
    }
  }

  /** Lists folders on an authenticated IMAP connection using RFC 6154 SPECIAL-USE when supported. */
  private async listFoldersOnConnection(
    socket: tls.TLSSocket,
    reader: LineSocketReader,
    nextTag: () => string,
    supportsSpecialUse: boolean,
  ): Promise<{ folders: WebmailFolderSummary[]; foldersComplete: boolean }> {
    // RFC 6154: a server may send special-use attributes only when asked. Fall back to the plain LIST when it refuses.
    let listLines: string[] | null = null;
    if (supportsSpecialUse) {
      reader.setOperationTimeout(this.timeoutMs);
      const extTag = nextTag();
      socket.write(`${extTag} LIST "" "*" RETURN (SPECIAL-USE)\r\n`);
      const extended = await readImapTagged(reader, extTag);
      if (extended.status === 'OK') listLines = extended.untagged;
    }
    if (listLines === null) {
      reader.setOperationTimeout(this.timeoutMs);
      const plainTag = nextTag();
      socket.write(`${plainTag} LIST "" "*"\r\n`);
      const list = await readImapTagged(reader, plainTag);
      if (list.status !== 'OK') {
        throw new DomainError('MAILBOX_SYNC_FAILED', 503, 'IMAP LIST command failed');
      }
      listLines = list.untagged;
    }
    return buildImapFolderSummariesWithCompleteness(listLines);
  }

  /** Reads the greeting, logs in, and negotiates post-login capabilities on an open IMAP connection. */
  private async loginAndCapabilities(
    socket: tls.TLSSocket,
    reader: LineSocketReader,
    nextTag: () => string,
    secret: WebmailImapSmtpSecret,
  ): Promise<{
    supportsSpecialUse: boolean;
    supportsCondstore: boolean;
    supportsMove: boolean;
    supportsUidPlus: boolean;
  }> {
    reader.setOperationTimeout(this.timeoutMs);
    const greeting = await reader.nextLine();
    if (!greeting.toUpperCase().startsWith('* OK')) {
      throw new DomainError('MAILBOX_AUTH_FAILED', 503, 'Unexpected IMAP server greeting');
    }
    reader.setOperationTimeout(this.timeoutMs);
    const loginTag = nextTag();
    socket.write(`${loginTag} LOGIN ${escapeImapQuoted(secret.username)} ${escapeImapQuoted(secret.password)}\r\n`);
    const login = await readImapTagged(reader, loginTag);
    if (login.status !== 'OK') {
      throw new DomainError('MAILBOX_AUTH_FAILED', 401, 'IMAP login rejected by server');
    }
    reader.setOperationTimeout(this.timeoutMs);
    const capTag = nextTag();
    socket.write(`${capTag} CAPABILITY\r\n`);
    const capability = await readImapTagged(reader, capTag);
    const capTokens = new Set<string>();
    for (const line of capability.untagged) {
      if (/^\* CAPABILITY /i.test(line)) {
        for (const token of line.toUpperCase().split(/\s+/)) capTokens.add(token);
      }
    }
    return {
      supportsSpecialUse: capTokens.has('SPECIAL-USE'),
      supportsCondstore: capTokens.has('CONDSTORE'),
      supportsMove: capTokens.has('MOVE'),
      supportsUidPlus: capTokens.has('UIDPLUS'),
    };
  }

  /** Reads the greeting, logs in and lists the folders on an open IMAP connection (tags A001 to A004). */
  private async loginAndListFoldersDetailed(
    socket: tls.TLSSocket,
    reader: LineSocketReader,
    secret: WebmailImapSmtpSecret,
  ): Promise<{ folders: WebmailFolderSummary[]; foldersComplete: boolean }> {
    let tagSeq = 1;
    const nextTag = () => `A${String(tagSeq++).padStart(3, '0')}`;
    const caps = await this.loginAndCapabilities(socket, reader, nextTag, secret);
    return this.listFoldersOnConnection(socket, reader, nextTag, caps.supportsSpecialUse);
  }

  private async loginAndListFolders(
    socket: tls.TLSSocket,
    reader: LineSocketReader,
    secret: WebmailImapSmtpSecret,
  ): Promise<WebmailFolderSummary[]> {
    return (await this.loginAndListFoldersDetailed(socket, reader, secret)).folders;
  }

  /**
   * Opens a reusable IMAP session that logs in once and executes folder listing plus multiple
   * folder syncs over a single TLS connection (#14296). Reconnects only on a dropped/tainted
   * socket or protocol error (never after MAILBOX_AUTH_FAILED). Call `close()` in a `finally` block.
   */
  openSyncSession(
    config: WebmailImapSmtpConfig,
    secret: WebmailImapSmtpSecret,
    options?: { deadlineMs?: number },
  ): ImapSyncSession {
    this.assertConfig(config);
    assertNoControlChars(secret.username, 'IMAP username');
    assertNoControlChars(secret.password, 'IMAP password');

    let active: ActiveImapConnection | null = null;
    let closed = false;
    const sessionDeadline = options?.deadlineMs ?? null;

    const dropConnection = (sendLogout: boolean): void => {
      const conn = active;
      active = null;
      if (!conn) return;
      if (sendLogout && conn.reader.isUsable()) {
        try {
          conn.socket.write(`${conn.nextTag()} LOGOUT\r\n`);
        } catch {
          // Ignore write errors while tearing down.
        }
      }
      conn.reader.dispose();
      conn.socket.destroy();
    };

    const effectiveDeadline = (localDeadline: number): number =>
      sessionDeadline !== null ? Math.min(localDeadline, sessionDeadline) : localDeadline;

    const ensureConnection = async (
      overallDeadline: number,
    ): Promise<{ conn: ActiveImapConnection; reused: boolean }> => {
      if (closed) {
        throw new DomainError('MAILBOX_CONNECTION_CLOSED', 503, 'IMAP sync session is closed');
      }
      if (active && active.reader.isUsable()) {
        active.reader.setOverallDeadline(overallDeadline);
        active.reader.setOperationTimeout(this.timeoutMs);
        return { conn: active, reused: true };
      }
      dropConnection(false);
      const connectTimeoutMs = Math.max(1, Math.min(this.timeoutMs, overallDeadline - Date.now()));
      const socket = await this.connectFn({
        host: config.imapHost,
        port: config.imapPort,
        mode: 'implicit',
        timeoutMs: connectTimeoutMs,
        ...this.tlsTestOverrides,
      });
      const reader = new LineSocketReader(socket, this.timeoutMs, overallDeadline);
      let tagSeq = 1;
      const nextTag = () => `S${String(tagSeq++).padStart(3, '0')}`;
      try {
        const caps = await this.loginAndCapabilities(socket, reader, nextTag, secret);
        const conn: ActiveImapConnection = {
          socket,
          reader,
          nextTag,
          supportsSpecialUse: caps.supportsSpecialUse,
          supportsCondstore: caps.supportsCondstore,
          supportsMove: caps.supportsMove,
          supportsUidPlus: caps.supportsUidPlus,
        };
        active = conn;
        return { conn, reused: false };
      } catch (error) {
        reader.dispose();
        socket.destroy();
        throw error;
      }
    };

    return {
      listFoldersDetailed: async (listOpts?: { deadlineMs?: number }) => {
        const overallDeadline = effectiveDeadline(listOpts?.deadlineMs ?? Date.now() + this.syncCeilingMs);
        const { conn, reused } = await ensureConnection(overallDeadline);
        try {
          const result = await this.listFoldersOnConnection(
            conn.socket,
            conn.reader,
            conn.nextTag,
            conn.supportsSpecialUse,
          );
          conn.reader.setOverallDeadline(sessionDeadline);
          return result;
        } catch (error) {
          dropConnection(false);
          if (reused && !isImapAuthError(error) && Date.now() < overallDeadline) {
            const fresh = await ensureConnection(overallDeadline);
            try {
              const result = await this.listFoldersOnConnection(
                fresh.conn.socket,
                fresh.conn.reader,
                fresh.conn.nextTag,
                fresh.conn.supportsSpecialUse,
              );
              fresh.conn.reader.setOverallDeadline(sessionDeadline);
              return result;
            } catch (retryError) {
              dropConnection(false);
              throw retryError;
            }
          }
          throw error;
        }
      },
      syncFolder: async (
        folderName: string,
        priorState: ImapFolderPriorState,
        opts?: ImapFolderSyncOptions,
      ): Promise<ImapFolderSyncResult> => {
        assertNoControlChars(folderName, 'IMAP folder');
        const effectiveSyncCeilingMs =
          opts?.syncCeilingMs !== undefined && Number.isFinite(opts.syncCeilingMs) && opts.syncCeilingMs > 0
            ? Math.min(Math.floor(opts.syncCeilingMs), this.syncCeilingMs)
            : this.syncCeilingMs;
        const overallDeadline = effectiveDeadline(Date.now() + effectiveSyncCeilingMs);

        const attempt = async (allowReconnectOnExamineError: boolean): Promise<ImapFolderSyncResult> => {
          const { conn, reused } = await ensureConnection(overallDeadline);
          let examineFinished = false;
          try {
            const { result, connectionReusable } = await this.syncFolderOnConnection(
              conn.socket,
              conn.reader,
              conn.nextTag,
              conn.supportsCondstore,
              folderName,
              priorState,
              opts,
              effectiveSyncCeilingMs,
              () => {
                examineFinished = true;
              },
            );
            if (!connectionReusable) {
              dropConnection(false);
            } else {
              conn.reader.setOverallDeadline(sessionDeadline);
            }
            return result;
          } catch (error) {
            // A tagged NO/BAD on EXAMINE leaves the IMAP connection synchronized for the next folder.
            if (isExamineRejectedError(error) && conn.reader.isUsable()) {
              conn.reader.setOverallDeadline(sessionDeadline);
              throw error;
            }
            dropConnection(false);
            if (
              allowReconnectOnExamineError &&
              reused &&
              !examineFinished &&
              !isImapAuthError(error) &&
              Date.now() < overallDeadline
            ) {
              return attempt(false);
            }
            throw error;
          }
        };

        return attempt(true);
      },
      applyThreadChanges: async (
        request: WebmailWritebackRequest,
        opts?: { deadlineMs?: number },
      ): Promise<WebmailWritebackResult> => {
        const overallDeadline = effectiveDeadline(opts?.deadlineMs ?? Date.now() + this.syncCeilingMs);
        const { conn, reused } = await ensureConnection(overallDeadline);
        try {
          const result = await this.applyThreadChangesOnConnection(
            conn.socket,
            conn.reader,
            conn.nextTag,
            { supportsMove: conn.supportsMove, supportsUidPlus: conn.supportsUidPlus },
            request,
          );
          conn.reader.setOverallDeadline(sessionDeadline);
          return result;
        } catch (error) {
          dropConnection(false);
          // Do not retry the whole request on a fresh socket after partial moves succeeded:
          // surface error.details.movedMessages so the worker persists confirmed destination UIDs first.
          const hasPartialMoved =
            error instanceof DomainError &&
            Array.isArray(error.details?.movedMessages) &&
            error.details.movedMessages.length > 0;
          if (
            reused &&
            !hasPartialMoved &&
            !isImapAuthError(error) &&
            Date.now() < overallDeadline &&
            !(error instanceof DomainError && error.details?.permanent === true)
          ) {
            const fresh = await ensureConnection(overallDeadline);
            try {
              const result = await this.applyThreadChangesOnConnection(
                fresh.conn.socket,
                fresh.conn.reader,
                fresh.conn.nextTag,
                { supportsMove: fresh.conn.supportsMove, supportsUidPlus: fresh.conn.supportsUidPlus },
                request,
              );
              fresh.conn.reader.setOverallDeadline(sessionDeadline);
              return result;
            } catch (retryError) {
              dropConnection(false);
              throw retryError;
            }
          }
          throw error;
        }
      },
      close: async (): Promise<void> => {
        if (closed) return;
        closed = true;
        dropConnection(true);
      },
    };
  }

  /** Verifies IMAP credentials over DNS-pinned IMAPS 993 and returns discovered mailbox folders plus listing completeness (#13850). */
  async verifyAndListFoldersDetailed(
    config: WebmailImapSmtpConfig,
    secret: WebmailImapSmtpSecret,
    options?: { deadlineMs?: number },
  ): Promise<{ folders: WebmailFolderSummary[]; foldersComplete: boolean }> {
    this.assertConfig(config);
    assertNoControlChars(secret.username, 'IMAP username');
    assertNoControlChars(secret.password, 'IMAP password');

    const overallDeadline = options?.deadlineMs ?? Date.now() + this.syncCeilingMs;
    const connectTimeoutMs = Math.max(1, Math.min(this.timeoutMs, overallDeadline - Date.now()));
    const socket = await this.connectFn({
      host: config.imapHost,
      port: config.imapPort,
      mode: 'implicit',
      timeoutMs: connectTimeoutMs,
      ...this.tlsTestOverrides,
    });
    const reader = new LineSocketReader(socket, this.timeoutMs, overallDeadline);
    try {
      const result = await this.loginAndListFoldersDetailed(socket, reader, secret);
      socket.write('A005 LOGOUT\r\n');
      return result;
    } finally {
      reader.dispose();
      socket.destroy();
    }
  }

  /** Verifies IMAP credentials over DNS-pinned IMAPS 993 and returns discovered mailbox folders. */
  async verifyAndListFolders(
    config: WebmailImapSmtpConfig,
    secret: WebmailImapSmtpSecret,
    options?: { deadlineMs?: number },
  ): Promise<WebmailFolderSummary[]> {
    return (await this.verifyAndListFoldersDetailed(config, secret, options)).folders;
  }

  /** Verifies SMTP credentials over DNS-pinned SMTPS 465 or STARTTLS 587. */
  async verifySmtp(
    config: WebmailImapSmtpConfig,
    secret: WebmailImapSmtpSecret,
    options?: { deadlineMs?: number },
  ): Promise<void> {
    this.assertConfig(config);
    const user = secret.smtpUsername ?? secret.username;
    const pass = secret.smtpPassword ?? secret.password;
    assertNoControlChars(user, 'SMTP username');
    assertNoControlChars(pass, 'SMTP password');

    const overallDeadline = options?.deadlineMs ?? Date.now() + this.syncCeilingMs;
    const connectTimeoutMs = Math.max(1, Math.min(this.timeoutMs, overallDeadline - Date.now()));
    const mode = config.smtpPort === 465 ? 'implicit' : 'starttls';
    const socket = await this.connectFn({
      host: config.smtpHost,
      port: config.smtpPort,
      mode,
      timeoutMs: connectTimeoutMs,
      ...this.tlsTestOverrides,
    });
    const reader = new LineSocketReader(socket, this.timeoutMs, overallDeadline);
    try {
      if (mode === 'implicit') {
        const greet = await readSmtpResponse(reader);
        if (greet.code !== 220) {
          throw new DomainError('MAILBOX_AUTH_FAILED', 503, `Unexpected SMTPS greeting ${greet.code}`);
        }
      }
      reader.setOperationTimeout(this.timeoutMs);
      socket.write('EHLO ludy.local\r\n');
      const ehlo = await readSmtpResponse(reader);
      if (ehlo.code !== 250) {
        throw new DomainError('MAILBOX_AUTH_FAILED', 503, `SMTP EHLO failed (${ehlo.code})`);
      }
      const authPlain = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
      reader.setOperationTimeout(this.timeoutMs);
      socket.write(`AUTH PLAIN ${authPlain}\r\n`);
      const authRes = await readSmtpResponse(reader);
      if (authRes.code !== 235) {
        throw new DomainError('MAILBOX_AUTH_FAILED', 401, 'SMTP authentication rejected by server');
      }
      socket.write('QUIT\r\n');
    } finally {
      reader.dispose();
      socket.destroy();
    }
  }

  /**
   * Appends an email that SMTP accepted to the mailbox's own Sent folder, because SMTP files no copy (#13942). Does
   * nothing when the server already filed one. Call it only after the outcome of the send is recorded: it takes
   * seconds, and a failure here says nothing about the send.
   */
  async saveSentCopy(
    config: WebmailImapSmtpConfig,
    secret: WebmailImapSmtpSecret,
    rawRfc822: string,
  ): Promise<void> {
    this.assertConfig(config);
    assertNoControlChars(secret.username, 'IMAP username');
    assertNoControlChars(secret.password, 'IMAP password');
    // Without a Message-ID a copy the server filed cannot be recognised.
    const messageId = extractHeaderMessageId(rawRfc822);
    if (messageId === null) return;
    const literal = Buffer.from(rawRfc822.replace(/\r\n|\r|\n/g, '\r\n'), 'utf8');

    const overallDeadline = Date.now() + Math.min(SENT_COPY_CEILING_MS + uploadTimeMs(literal.byteLength), this.syncCeilingMs);
    const socket = await this.connectFn({
      host: config.imapHost,
      port: config.imapPort,
      mode: 'implicit',
      timeoutMs: Math.max(1, Math.min(this.timeoutMs, overallDeadline - Date.now())),
      ...this.tlsTestOverrides,
    });
    const reader = new LineSocketReader(socket, this.timeoutMs, overallDeadline);
    let tagSeq = 1;
    const nextTag = () => `C${String(tagSeq++).padStart(3, '0')}`;
    try {
      const folders = await this.loginAndListFolders(socket, reader, secret);
      const sentFolders = folders.filter((folder) => folder.kind === 'sent').slice(0, MAX_SENT_FOLDERS_CHECKED);
      const target = sentFolders[0];
      if (!target) throw new DomainError('MAILBOX_SENT_FOLDER_MISSING', 404, 'IMAP server lists no Sent folder');

      const alreadyFiled = async (): Promise<boolean> => {
        for (const folder of sentFolders) {
          reader.setOperationTimeout(this.timeoutMs);
          const examineTag = nextTag();
          socket.write(`${examineTag} EXAMINE ${escapeImapQuoted(folder.providerFolderId)}\r\n`);
          const examined = await readImapTagged(reader, examineTag);
          const uids = new Set<number>();
          let searched = false;
          if (examined.status === 'OK') {
            reader.setOperationTimeout(this.timeoutMs);
            const searchTag = nextTag();
            socket.write(`${searchTag} UID SEARCH HEADER Message-ID ${escapeImapQuoted(messageId)}\r\n`);
            searched = (await reader.readSearchTagged(searchTag, uids)).status === 'OK';
          }
          // Not knowing is not the same as "no copy": a missing copy is better than two. Only the main folder must answer.
          if (!searched && folder === target) throw new DomainError('MAILBOX_SYNC_FAILED', 503, 'IMAP Sent folder could not be searched');
          if (uids.size > 0) return true;
        }
        return false;
      };

      let filed = await alreadyFiled();
      if (!filed) {
        // Some servers file their own copy a moment after they accept the email.
        await new Promise<void>((resolve) => setTimeout(resolve, this.sentCopyRecheckMs));
        filed = await alreadyFiled();
      }
      if (!filed) {
        reader.setOperationTimeout(this.timeoutMs);
        const appendTag = nextTag();
        socket.write(
          `${appendTag} APPEND ${escapeImapQuoted(target.providerFolderId)} (\\Seen) {${literal.byteLength}}\r\n`,
        );
        let line = await reader.nextLine();
        for (let guard = 0; guard < 100 && line.startsWith('* '); guard += 1) line = await reader.nextLine();
        if (!line.startsWith('+')) {
          throw new DomainError('MAILBOX_APPEND_REFUSED', 503, 'IMAP server refused the copy of the sent email');
        }
        reader.setOperationTimeout(Math.max(this.messageTimeoutMs, uploadTimeMs(literal.byteLength)));
        socket.write(literal);
        socket.write('\r\n');
        const appended = await readImapTagged(reader, appendTag);
        if (appended.status !== 'OK') {
          throw new DomainError('MAILBOX_APPEND_REFUSED', 503, 'IMAP server refused the copy of the sent email');
        }
      }
      socket.write(`${nextTag()} LOGOUT\r\n`);
    } finally {
      reader.dispose();
      socket.destroy();
    }
  }

  /** Sends a raw RFC 822 message over DNS-pinned SMTPS 465 or STARTTLS 587. */
  async sendRaw(
    config: WebmailImapSmtpConfig,
    secret: WebmailImapSmtpSecret,
    input: WebmailRawSendInput,
  ): Promise<WebmailRawSendResult> {
    this.assertConfig(config);
    const user = secret.smtpUsername ?? secret.username;
    const pass = secret.smtpPassword ?? secret.password;
    assertNoControlChars(user, 'SMTP username');
    assertNoControlChars(pass, 'SMTP password');
    const fromAddress = assertSmtpEnvelopeAddress(input.fromAddress, 'fromAddress');
    if (input.recipients.length === 0) {
      throw new DomainError('MAILBOX_SEND_INVALID', 400, 'At least one recipient is required');
    }
    const recipients = input.recipients.map((rcpt) => assertSmtpEnvelopeAddress(rcpt, 'recipient'));
    const stuffed = dotStuffSmtpBody(input.rawRfc822);
    const stuffedBytes = Buffer.byteLength(stuffed, 'utf8');
    const uploadBudgetMs = uploadTimeMs(stuffedBytes);
    // Keep syncCeilingMs unchanged for small payloads (<= 400 KiB); extend overallDeadline for larger
    // payloads by the upload time beyond messageTimeoutMs so slow 25 MB (up to ~35 MB base64 MIME)
    // SMTP sends are not cut short after handshake and RCPT TO round trips (#14073).
    const extraUploadMs =
      stuffedBytes > SLOW_UPLOAD_BYTES_PER_SECOND ? Math.max(0, uploadBudgetMs - this.messageTimeoutMs) : 0;
    const overallDeadline = Date.now() + this.syncCeilingMs + Math.min(extraUploadMs, MAX_SEND_EXTRA_UPLOAD_MS);
    const connectTimeoutMs = Math.max(1, Math.min(this.timeoutMs, overallDeadline - Date.now()));
    const mode = config.smtpPort === 465 ? 'implicit' : 'starttls';
    const socket = await this.connectFn({
      host: config.smtpHost,
      port: config.smtpPort,
      mode,
      timeoutMs: connectTimeoutMs,
      ...this.tlsTestOverrides,
    });
    const reader = new LineSocketReader(socket, this.timeoutMs, overallDeadline);
    try {
      if (mode === 'implicit') {
        const greet = await readSmtpResponse(reader);
        if (greet.code !== 220) {
          throw new DomainError('MAILBOX_SEND_FAILED', 503, `Unexpected SMTPS greeting ${greet.code}`, {
            definite: true,
            phase: 'pre_data',
            smtpCode: greet.code,
          });
        }
      }
      reader.setOperationTimeout(this.timeoutMs);
      socket.write('EHLO ludy.local\r\n');
      const ehlo = await readSmtpResponse(reader);
      if (ehlo.code !== 250) {
        throw new DomainError('MAILBOX_SEND_FAILED', 503, `SMTP EHLO failed (${ehlo.code})`, {
          definite: true,
          phase: 'pre_data',
          smtpCode: ehlo.code,
        });
      }
      const authPlain = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
      reader.setOperationTimeout(this.timeoutMs);
      socket.write(`AUTH PLAIN ${authPlain}\r\n`);
      const authRes = await readSmtpResponse(reader);
      if (authRes.code !== 235) {
        throw new DomainError('MAILBOX_AUTH_FAILED', 401, 'SMTP authentication rejected by server');
      }
      reader.setOperationTimeout(this.timeoutMs);
      socket.write(`MAIL FROM:<${fromAddress}>\r\n`);
      const mailFrom = await readSmtpResponse(reader);
      if (mailFrom.code !== 250) {
        throw new DomainError('MAILBOX_SEND_FAILED', 503, `SMTP MAIL FROM rejected (${mailFrom.code})`, {
          definite: true,
          phase: 'pre_data',
          smtpCode: mailFrom.code,
        });
      }
      for (const rcpt of recipients) {
        reader.setOperationTimeout(this.timeoutMs);
        socket.write(`RCPT TO:<${rcpt}>\r\n`);
        const rcptRes = await readSmtpResponse(reader);
        if (rcptRes.code !== 250 && rcptRes.code !== 251) {
          throw new DomainError('MAILBOX_SEND_FAILED', 503, `SMTP RCPT TO rejected (${rcptRes.code})`, {
            definite: true,
            phase: 'pre_data',
            smtpCode: rcptRes.code,
          });
        }
      }
      reader.setOperationTimeout(this.timeoutMs);
      socket.write('DATA\r\n');
      const dataStart = await readSmtpResponse(reader);
      if (dataStart.code !== 354) {
        throw new DomainError('MAILBOX_SEND_FAILED', 503, `SMTP DATA rejected (${dataStart.code})`, {
          definite: true,
          phase: 'pre_data',
          smtpCode: dataStart.code,
        });
      }
      // overallDeadline still ends it.
      reader.setOperationTimeout(Math.max(this.messageTimeoutMs, uploadBudgetMs));
      socket.write(`${stuffed}\r\n.\r\n`);
      const dataDone = await readSmtpResponse(reader);
      if (dataDone.code !== 250) {
        throw new DomainError('MAILBOX_SEND_FAILED', 503, `SMTP message delivery failed (${dataDone.code})`, {
          // 552: the server took no email because it is over its size limit. Any other answer here stays uncertain.
          definite: dataDone.code === 552,
          phase: 'post_data',
          smtpCode: dataDone.code,
        });
      }
      socket.write('QUIT\r\n');
      const messageId = extractHeaderMessageId(input.rawRfc822);
      return {
        providerMessageId: messageId ?? `smtp-${Date.now()}`,
        providerThreadId: input.providerThreadId ?? sentThreadId(messageId),
      };
    } finally {
      reader.dispose();
      socket.destroy();
    }
  }

  /**
   * Incremental IMAP folder sync over DNS-pinned IMAPS 993.
   * Supports CONDSTORE (CHANGEDSINCE) when advertised and falls back to full UID/FLAGS
   * reconciliation on non-CONDSTORE servers; resets folder cursor automatically on UIDVALIDITY change.
   */
  async syncFolder(
    config: WebmailImapSmtpConfig,
    secret: WebmailImapSmtpSecret,
    folderName: string,
    priorState: ImapFolderPriorState,
    opts?: ImapFolderSyncOptions,
  ): Promise<ImapFolderSyncResult> {
    this.assertConfig(config);
    assertNoControlChars(secret.username, 'IMAP username');
    assertNoControlChars(secret.password, 'IMAP password');
    assertNoControlChars(folderName, 'IMAP folder');

    const effectiveSyncCeilingMs =
      opts?.syncCeilingMs !== undefined && Number.isFinite(opts.syncCeilingMs) && opts.syncCeilingMs > 0
        ? Math.min(Math.floor(opts.syncCeilingMs), this.syncCeilingMs)
        : this.syncCeilingMs;
    const overallDeadline = Date.now() + effectiveSyncCeilingMs;
    const connectTimeoutMs = Math.max(1, Math.min(this.timeoutMs, overallDeadline - Date.now()));
    const socket = await this.connectFn({
      host: config.imapHost,
      port: config.imapPort,
      mode: 'implicit',
      timeoutMs: connectTimeoutMs,
      ...this.tlsTestOverrides,
    });
    const reader = new LineSocketReader(socket, this.timeoutMs, overallDeadline);
    let tagSeq = 1;
    const nextTag = () => `S${String(tagSeq++).padStart(3, '0')}`;

    try {
      reader.setOperationTimeout(this.timeoutMs);
      const greeting = await reader.nextLine();
      if (!greeting.toUpperCase().startsWith('* OK')) {
        throw new DomainError('MAILBOX_AUTH_FAILED', 503, 'Unexpected IMAP server greeting');
      }

      reader.setOperationTimeout(this.timeoutMs);
      const capTag = nextTag();
      socket.write(`${capTag} CAPABILITY\r\n`);
      const capRes = await readImapTagged(reader, capTag);
      const supportsCondstore = capRes.untagged.some((line) => /\bCONDSTORE\b/i.test(line));

      reader.setOperationTimeout(this.timeoutMs);
      const loginTag = nextTag();
      socket.write(`${loginTag} LOGIN ${escapeImapQuoted(secret.username)} ${escapeImapQuoted(secret.password)}\r\n`);
      const loginRes = await readImapTagged(reader, loginTag);
      if (loginRes.status !== 'OK') {
        throw new DomainError('MAILBOX_AUTH_FAILED', 401, 'IMAP login rejected by server');
      }

      const { result, connectionReusable } = await this.syncFolderOnConnection(
        socket,
        reader,
        nextTag,
        supportsCondstore,
        folderName,
        priorState,
        opts,
        effectiveSyncCeilingMs,
      );
      if (connectionReusable) {
        const logoutTag = nextTag();
        socket.write(`${logoutTag} LOGOUT\r\n`);
      }
      return result;
    } finally {
      reader.dispose();
      socket.destroy();
    }
  }

  private async syncFolderOnConnection(
    socket: tls.TLSSocket,
    reader: LineSocketReader,
    nextTag: () => string,
    supportsCondstore: boolean,
    folderName: string,
    priorState: ImapFolderPriorState,
    opts: ImapFolderSyncOptions | undefined,
    effectiveSyncCeilingMs: number,
    onExamineOk?: () => void,
  ): Promise<{ result: ImapFolderSyncResult; connectionReusable: boolean }> {
    const maxMessages = Math.min(Math.max(opts?.maxMessages ?? 50, 1), 100);
    {
      reader.setOperationTimeout(this.timeoutMs);
      const examineTag = nextTag();
      const examineSuffix = supportsCondstore ? ' (CONDSTORE)' : '';
      socket.write(`${examineTag} EXAMINE ${escapeImapQuoted(folderName)}${examineSuffix}\r\n`);
      const examineRes = await readImapTagged(reader, examineTag);
      if (examineRes.status !== 'OK') {
        throw new DomainError('MAILBOX_SYNC_FAILED', 503, `IMAP EXAMINE failed for ${folderName}`, {
          examineFailed: true,
        });
      }
      onExamineOk?.();

      let existsCount: number | null = null;
      let uidvalidity: number | null = null;
      let uidnext: number | null = null;
      let highestmodseq: string | null = null;
      let sawNoModseq = false;
      for (const line of examineRes.untagged) {
        const ex = /^\*\s+(\d+)\s+EXISTS\b/i.exec(line);
        if (ex?.[1]) {
          const parsed = Number(ex[1]);
          if (Number.isSafeInteger(parsed) && parsed >= 0) existsCount = parsed;
        }
        const uv = /\[UIDVALIDITY\s+(\d+)\]/i.exec(line);
        if (uv?.[1]) uidvalidity = Number(uv[1]);
        const un = /\[UIDNEXT\s+(\d+)\]/i.exec(line);
        if (un?.[1]) uidnext = Number(un[1]);
        const hm = /\[HIGHESTMODSEQ\s+([1-9]\d*)\]/i.exec(line);
        if (hm?.[1]) highestmodseq = hm[1];
        if (/\[NOMODSEQ\]/i.test(line)) sawNoModseq = true;
      }

      const uidvalidityReset =
        priorState.uidvalidity !== null && uidvalidity !== null && priorState.uidvalidity !== uidvalidity;
      const knownUidSet = new Set<number>(uidvalidityReset ? [] : priorState.knownUids);

      // Query UIDs in bounded windows so no single `* SEARCH ...` response line exceeds MAX_LINE_BYTES (65,536).
      // Prefer immutable UID-range chunks (`UID 1:4000`, `UID 4001:8000`, ...) whenever UIDNEXT is bounded and
      // reasonably dense (immune to concurrent EXPUNGE sequence shifts). For sparse UID spaces, use sequence-number
      // windows and fall back to a single streaming `UID SEARCH ALL` if any EXPUNGE shifts sequence numbers mid-scan.
      const serverUidSet = new Set<number>();
      const runUidSearch = async (criteria: string): Promise<{ sawExpunge: boolean }> => {
        reader.setOperationTimeout(this.timeoutMs);
        const searchTag = nextTag();
        socket.write(`${searchTag} UID SEARCH ${criteria}\r\n`);
        const searchRes = await reader.readSearchTagged(searchTag, serverUidSet);
        if (searchRes.status !== 'OK') {
          throw new DomainError('MAILBOX_SYNC_FAILED', 503, 'IMAP UID SEARCH failed');
        }
        return { sawExpunge: searchRes.sawExpunge };
      };

      const canUseUidWindows =
        uidnext !== null &&
        uidnext > 1 &&
        Math.ceil((uidnext - 1) / UID_SEARCH_CHUNK_SIZE) <= MAX_WINDOWED_SEARCH_CHUNKS &&
        (existsCount === null || uidnext - 1 <= Math.max(existsCount * 4, UID_SEARCH_CHUNK_SIZE * 4));

      if (existsCount === 0) {
        // Empty folder: no UID SEARCH needed.
      } else if (canUseUidWindows && uidnext !== null) {
        for (let start = 1; start < uidnext; start += UID_SEARCH_CHUNK_SIZE) {
          const end = Math.min(start + UID_SEARCH_CHUNK_SIZE - 1, uidnext - 1);
          await runUidSearch(`UID ${start}:${end}`);
        }
      } else if (existsCount !== null) {
        if (existsCount > MAX_SEARCH_UIDS) {
          throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'IMAP folder message count exceeded sync limit');
        }
        if (Math.ceil(existsCount / UID_SEARCH_CHUNK_SIZE) <= MAX_WINDOWED_SEARCH_CHUNKS) {
          let shifted = false;
          for (let start = 1; start <= existsCount; start += UID_SEARCH_CHUNK_SIZE) {
            const end = Math.min(start + UID_SEARCH_CHUNK_SIZE - 1, existsCount);
            const { sawExpunge } = await runUidSearch(`${start}:${end}`);
            if (sawExpunge) {
              shifted = true;
              break;
            }
          }
          if (shifted) {
            // Concurrent EXPUNGE shifted sequence numbers between pages: re-scan atomically with streaming SEARCH ALL
            // so no shifted surviving UID is ever misclassified as deleted.
            serverUidSet.clear();
            await runUidSearch('ALL');
          }
        } else {
          // Above MAX_WINDOWED_SEARCH_CHUNKS, a single streaming `UID SEARCH ALL` avoids >16 sequential RTTs
          // under DEFAULT_TIMEOUT_MS while readSearchTagged bounds line memory and total UIDs.
          await runUidSearch('ALL');
        }
      } else {
        await runUidSearch('ALL');
      }

      const serverUids = [...serverUidSet].sort((a, b) => a - b);

      const deletedUids: number[] = [];
      for (const knownUid of knownUidSet) {
        if (!serverUidSet.has(knownUid)) deletedUids.push(knownUid);
      }

      const flagUpdates: WebmailFlagUpdate[] = [];
      const presentKnownUids = serverUids.filter((u) => knownUidSet.has(u));
      let nextFlagSweepOffset = 0;
      let nextCondstoreAfterUid = 0;
      let nextCondstoreTargetModseq: string | null = null;
      let completedCondstoreTargetModseq: string | null = null;
      let condstoreHasNewerModseq = false;
      let flagSweepIncomplete = false;
      let enteredCondstoreMode = false;
      let needsFullCondstoreSweep = false;
      let abortedEarly = false;
      let stoppedForTimeBudget = false;
      const parseFlagLines = (lines: readonly string[], additiveOnly = false) => {
        for (const line of lines) {
          const uidMatch = /\bUID\s+(\d+)\b/i.exec(line);
          const flagsMatch = /\bFLAGS\s+\(([^)]*)\)/i.exec(line);
          if (!uidMatch?.[1] || !flagsMatch) continue;
          const flagsText = flagsMatch[1]!.toLowerCase();
          const isRead = flagsText.includes('\\seen');
          const isFlagged = flagsText.includes('\\flagged');
          if (additiveOnly) {
            // One-time baseline sweeps run against folders whose steady-state CONDSTORE delta previously left
            // untouched messages alone; emit only true flags so Ludy-local read/starred (true) state and
            // thread-level stars are preserved (no IMAP write-back exists yet, #14317).
            if (!isRead && !isFlagged) continue;
            flagUpdates.push({
              providerUid: Number(uidMatch[1]),
              providerFolderId: folderName,
              ...(isRead ? { isRead: true } : {}),
              ...(isFlagged ? { isFlagged: true } : {}),
            });
            continue;
          }
          flagUpdates.push({
            providerUid: Number(uidMatch[1]),
            providerFolderId: folderName,
            isRead,
            isFlagged,
          });
        }
      };

      const priorFlagSweepOffset =
        !uidvalidityReset &&
        priorState.flagSweepOffset !== undefined &&
        Number.isInteger(priorState.flagSweepOffset) &&
        priorState.flagSweepOffset > 0
          ? priorState.flagSweepOffset
          : 0;
      const priorCondstoreReady =
        !uidvalidityReset &&
        !sawNoModseq &&
        priorState.condstoreSynced === true &&
        priorFlagSweepOffset === 0;
      // Only resume a partial CONDSTORE sweep when it is either steady-state delta (condstoreSynced: true)
      // or an explicitly marked full baseline sweep (condstoreFullSweep: true); never resume a legacy
      // pre-marker CHANGEDSINCE partial cursor as if UIDs <= condstoreAfterUid were fully reconciled (#14317).
      const canResumePartialCondstoreSweep = priorCondstoreReady || priorState.condstoreFullSweep === true;

      const priorCondstoreAfterUid =
        !uidvalidityReset &&
        !sawNoModseq &&
        canResumePartialCondstoreSweep &&
        priorState.condstoreAfterUid !== undefined &&
        Number.isInteger(priorState.condstoreAfterUid) &&
        priorState.condstoreAfterUid > 0
          ? priorState.condstoreAfterUid
          : 0;
      const priorCondstoreTargetModseq =
        !uidvalidityReset &&
        !sawNoModseq &&
        canResumePartialCondstoreSweep &&
        priorCondstoreAfterUid > 0 &&
        priorState.condstoreTargetModseq &&
        /^[1-9]\d*$/.test(priorState.condstoreTargetModseq)
          ? priorState.condstoreTargetModseq
          : null;

      if (!uidvalidityReset && presentKnownUids.length > 0) {
        if (
          supportsCondstore &&
          !sawNoModseq &&
          priorState.highestmodseq &&
          /^[1-9]\d*$/.test(priorState.highestmodseq)
        ) {
          enteredCondstoreMode = true;
          // Run one full chunked flag sweep (without CHANGEDSINCE) before trusting prior highestmodseq when
          // transitioning from non-CONDSTORE rotating sweep or reading a cursor without a CONDSTORE mode marker (#14317).
          needsFullCondstoreSweep = !priorCondstoreReady;
          // RFC 7162: if EXAMINE reports the exact same positive HIGHESTMODSEQ and no partial sweep is pending,
          // no message flags changed since prior sync.
          const resumeAfterUid = priorCondstoreAfterUid;
          // Pin the target MODSEQ to the snapshot from the first pass of a multi-pass sweep so flag changes
          // on UIDs <= resumeAfterUid that happen between passes are NEVER skipped when the sweep completes.
          const sweepTargetModseq =
            priorCondstoreTargetModseq ??
            (highestmodseq !== null && /^[1-9]\d*$/.test(highestmodseq) ? highestmodseq : null);
          if (
            needsFullCondstoreSweep ||
            resumeAfterUid > 0 ||
            highestmodseq === null ||
            highestmodseq !== priorState.highestmodseq
          ) {
            const targetUids =
              resumeAfterUid > 0 ? presentKnownUids.filter((u) => u > resumeAfterUid) : presentKnownUids;
            const condstoreChunks = buildUidSequenceChunkMeta(
              targetUids,
              CONDSTORE_FLAG_SWEEP_CHUNK_SIZE,
              MAX_IMAP_SEQSET_CHARS,
            );
            // Reserve half of the sync ceiling for new-message downloads so huge folders never starve new mail.
            const condstoreBudgetDeadline =
              Date.now() + Math.max(this.timeoutMs, Math.floor(effectiveSyncCeilingMs / 2));
            const changedSinceClause = needsFullCondstoreSweep
              ? ''
              : ` (CHANGEDSINCE ${priorState.highestmodseq})`;
            let lastSweptUid = resumeAfterUid;
            for (let idx = 0; idx < condstoreChunks.length; idx += 1) {
              const chunk = condstoreChunks[idx]!;
              const remainingMs = reader.remainingOverallMs();
              if (
                (remainingMs !== null && remainingMs <= 0) ||
                (idx > 0 && (idx >= MAX_CONDSTORE_CHUNKS_PER_PASS || Date.now() >= condstoreBudgetDeadline))
              ) {
                flagSweepIncomplete = true;
                nextCondstoreAfterUid = lastSweptUid;
                nextCondstoreTargetModseq = sweepTargetModseq;
                break;
              }
              reader.setOperationTimeout(this.timeoutMs);
              const flagTag = nextTag();
              socket.write(
                `${flagTag} UID FETCH ${chunk.seqSet} (UID FLAGS)${changedSinceClause}\r\n`,
              );
              let flagRes: { status: string; untagged: string[] };
              try {
                flagRes = await readImapTagged(reader, flagTag);
              } catch (error) {
                if (error instanceof EgressError && error.code === 'timeout') {
                  flagSweepIncomplete = true;
                  abortedEarly = true;
                  stoppedForTimeBudget = true;
                  nextCondstoreAfterUid = lastSweptUid;
                  nextCondstoreTargetModseq = sweepTargetModseq;
                  break;
                }
                throw error;
              }
              if (flagRes.status !== 'OK') {
                flagSweepIncomplete = true;
                nextCondstoreAfterUid = lastSweptUid;
                nextCondstoreTargetModseq = sweepTargetModseq;
                break;
              }
              parseFlagLines(flagRes.untagged, needsFullCondstoreSweep);
              lastSweptUid = chunk.maxUid;
            }
            if (!flagSweepIncomplete) {
              if (priorCondstoreTargetModseq !== null) {
                // Multi-pass sweep finished: advance watermark strictly to the pass-1 target snapshot
                // (never past concurrent edits on earlier UIDs); if server HIGHESTMODSEQ rose, mark hasMore.
                if (highestmodseq !== null && BigInt(highestmodseq) < BigInt(priorCondstoreTargetModseq)) {
                  completedCondstoreTargetModseq = highestmodseq;
                } else {
                  completedCondstoreTargetModseq = priorCondstoreTargetModseq;
                  if (highestmodseq !== null && BigInt(highestmodseq) > BigInt(priorCondstoreTargetModseq)) {
                    condstoreHasNewerModseq = true;
                  }
                }
              }
              // When an additive-only full baseline sweep finishes against a higher server HIGHESTMODSEQ,
              // hold the watermark at priorState.highestmodseq and schedule one steady-state CHANGEDSINCE
              // delta pass so remote flag-clears made above priorState.highestmodseq are never dropped (#14339).
              if (
                needsFullCondstoreSweep &&
                priorState.highestmodseq &&
                /^[1-9]\d*$/.test(priorState.highestmodseq)
              ) {
                const candidateModseq = completedCondstoreTargetModseq ?? highestmodseq;
                if (candidateModseq !== null && BigInt(candidateModseq) > BigInt(priorState.highestmodseq)) {
                  completedCondstoreTargetModseq = priorState.highestmodseq;
                  condstoreHasNewerModseq = true;
                }
              }
            }
          }
        } else {
          // Rotate across all known UIDs in batches of 200 so non-CONDSTORE servers reconcile flags for older messages too.
          const FLAG_SWEEP_BATCH = 200;
          const total = presentKnownUids.length;
          const rawStart = priorState.flagSweepOffset ?? 0;
          const start = Number.isInteger(rawStart) && rawStart >= 0 && rawStart < total ? rawStart : 0;
          const slice = presentKnownUids.slice(start, start + FLAG_SWEEP_BATCH);
          nextFlagSweepOffset = start + FLAG_SWEEP_BATCH < total ? start + FLAG_SWEEP_BATCH : 0;
          reader.setOperationTimeout(this.timeoutMs);
          const flagTag = nextTag();
          socket.write(`${flagTag} UID FETCH ${slice.join(',')} (UID FLAGS)\r\n`);
          const flagRes = await readImapTagged(reader, flagTag);
          if (flagRes.status === 'OK') {
            parseFlagLines(flagRes.untagged);
          }
        }
      }

      const effectiveHighestModseq = sawNoModseq
        ? null
        : flagSweepIncomplete
          ? priorState.highestmodseq
          : (completedCondstoreTargetModseq ?? highestmodseq);
      const condstoreSynced =
        supportsCondstore &&
        !sawNoModseq &&
        effectiveHighestModseq !== null &&
        /^[1-9]\d*$/.test(effectiveHighestModseq) &&
        (enteredCondstoreMode
          ? !needsFullCondstoreSweep || !flagSweepIncomplete
          : presentKnownUids.length === 0);
      const nextCondstoreFullSweep =
        enteredCondstoreMode && needsFullCondstoreSweep && flagSweepIncomplete && nextCondstoreAfterUid > 0;

      if (abortedEarly || (flagSweepIncomplete && (reader.remainingOverallMs() ?? 1) <= 0)) {
        const madeCondstoreProgress =
          flagUpdates.length > 0 ||
          deletedUids.length > 0 ||
          nextCondstoreAfterUid > priorCondstoreAfterUid;
        if (!madeCondstoreProgress) {
          socket.destroy();
          throw new EgressError('timeout', 'mail server timed out');
        }
        return {
          result: {
            state: {
              providerFolderId: folderName,
              uidvalidity,
              uidnext,
              highestmodseq: effectiveHighestModseq,
              uidvalidityReset,
            },
            upserts: [],
            deletedUids,
            flagUpdates,
            nextFlagSweepOffset,
            nextCondstoreAfterUid,
            nextCondstoreTargetModseq,
            condstoreSynced,
            nextCondstoreFullSweep,
            hasMore: true,
          },
          connectionReusable: false,
        };
      }

      // Fetch missing UIDs in deterministic ascending order so backfills > maxMessages drain completely without starvation.
      const missingUids = serverUids.filter((u) => !knownUidSet.has(u));
      const newUids = missingUids.slice(0, maxMessages);
      const hasMore = missingUids.length > newUids.length;

      // Pre-check RFC822.SIZE so an oversized message (> 25 MiB) never aborts the entire folder sync.
      const sizeByUid = new Map<number, number>();
      if (newUids.length > 0) {
        reader.setOperationTimeout(this.timeoutMs);
        const sizeTag = nextTag();
        socket.write(`${sizeTag} UID FETCH ${newUids.join(',')} (UID RFC822.SIZE)\r\n`);
        const sizeRes = await readImapTagged(reader, sizeTag);
        if (sizeRes.status === 'OK') {
          for (const line of sizeRes.untagged) {
            const uMatch = /\bUID\s+(\d+)\b/i.exec(line);
            const sMatch = /\bRFC822\.SIZE\s+(\d+)\b/i.exec(line);
            if (uMatch?.[1] && sMatch?.[1]) {
              sizeByUid.set(Number(uMatch[1]), Number(sMatch[1]));
            }
          }
        }
      }

      const maxRawBytes =
        opts?.maxRawBytes !== undefined && Number.isFinite(opts.maxRawBytes) && opts.maxRawBytes > 0
          ? Math.floor(opts.maxRawBytes)
          : null;
      const upserts: WebmailSyncedRawMessage[] = [];
      let accumulatedRawBytes = 0;
      let stoppedForByteBudget = false;
      for (const uid of newUids) {
        if ((reader.remainingOverallMs() ?? 1) <= 0 && upserts.length > 0) {
          stoppedForTimeBudget = true;
          break;
        }
        const reportedSize = sizeByUid.get(uid) ?? null;
        const isOversized = reportedSize !== null && reportedSize > MAX_LITERAL_BYTES;
        if (
          maxRawBytes !== null &&
          upserts.length > 0 &&
          (accumulatedRawBytes >= maxRawBytes ||
            (!isOversized && reportedSize !== null && accumulatedRawBytes + reportedSize > maxRawBytes))
        ) {
          stoppedForByteBudget = true;
          break;
        }
        reader.setOperationTimeout(this.messageTimeoutMs);
        const fetchTag = nextTag();
        const fetchItem = isOversized ? 'BODY.PEEK[HEADER]' : 'BODY.PEEK[]';
        socket.write(`${fetchTag} UID FETCH ${uid} (UID FLAGS INTERNALDATE ${fetchItem})\r\n`);
        let rawBytes: Uint8Array | null = null;
        let isRead = false;
        let isFlagged = false;
        let internalDate: string | null = null;
        let overflowedOnWire = false;
        let sawFetchTag = false;

        try {
          for (let guard = 0; guard < 200; guard += 1) {
            const line = await reader.nextLine();
            if (line.startsWith(`${fetchTag} `)) {
              sawFetchTag = true;
              break;
            }
            const flagsMatch = /\bFLAGS\s+\(([^)]*)\)/i.exec(line);
            if (flagsMatch?.[1] !== undefined) {
              const flagsText = flagsMatch[1].toLowerCase();
              isRead = flagsText.includes('\\seen');
              isFlagged = flagsText.includes('\\flagged');
            }
            const dateMatch = /\bINTERNALDATE\s+"([^"]+)"/i.exec(line);
            if (dateMatch?.[1]) {
              const parsedDate = Date.parse(dateMatch[1]);
              if (!Number.isNaN(parsedDate)) internalDate = new Date(parsedDate).toISOString();
            }
            const litMatch = /\{(\d+)\}$/.exec(line);
            if (litMatch?.[1]) {
              const litSize = Number(litMatch[1]);
              if (litSize > MAX_LITERAL_BYTES) {
                // Server sent an unannounced oversized literal: persist stub for this UID and stop reading this socket
                // so earlier fetched messages and this stub are committed cleanly without looping.
                overflowedOnWire = true;
                rawBytes = buildOversizedMessageStub(null, litSize);
                break;
              }
              rawBytes = await reader.readBytes(litSize);
              // Consume trailing closing parenthesis line of FETCH response.
              await reader.nextLine();
            }
          }
        } catch (error) {
          // If at least one message already downloaded cleanly and a later message exceeds its per-message
          // or overall sync timeout, return the collected batch with hasMore: true so the cursor advances cleanly.
          if (error instanceof EgressError && error.code === 'timeout' && upserts.length > 0) {
            abortedEarly = true;
            stoppedForTimeBudget = true;
            break;
          }
          throw error;
        }

        // Never reuse a socket whose FETCH completion tag was not consumed (leftover lines could desync the next EXAMINE).
        if (!sawFetchTag && !overflowedOnWire) {
          abortedEarly = true;
          if (upserts.length === 0) {
            throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'IMAP FETCH response exceeded line guard');
          }
          break;
        }

        const providerMessageId = `imap:${folderName}:${uidvalidity ?? 0}:${uid}`;
        if (isOversized) {
          const stubBytes = buildOversizedMessageStub(rawBytes, reportedSize);
          accumulatedRawBytes += stubBytes.byteLength;
          upserts.push({
            providerMessageId,
            providerThreadId: (opts?.isSentFolder ? sentThreadIdOfRaw(stubBytes) : null) ?? providerMessageId,
            providerFolderIds: [folderName],
            providerUid: uid,
            rawRfc822: stubBytes,
            isRead,
            isFlagged,
            internalDate,
            ...(opts?.isCustomFolder ? {} : { direction: opts?.isSentFolder ? 'outbound' : 'inbound' }),
          });
        } else if (rawBytes) {
          accumulatedRawBytes += rawBytes.byteLength;
          upserts.push({
            providerMessageId,
            providerThreadId: (opts?.isSentFolder ? sentThreadIdOfRaw(rawBytes) : null) ?? providerMessageId,
            providerFolderIds: [folderName],
            providerUid: uid,
            rawRfc822: rawBytes,
            isRead,
            isFlagged,
            internalDate,
            ...(opts?.isCustomFolder ? {} : { direction: opts?.isSentFolder ? 'outbound' : 'inbound' }),
          });
        }

        if (overflowedOnWire) {
          abortedEarly = true;
          break;
        }
      }

      return {
        result: {
          state: {
            providerFolderId: folderName,
            uidvalidity,
            uidnext,
            highestmodseq: effectiveHighestModseq,
            uidvalidityReset,
          },
          upserts,
          deletedUids,
          flagUpdates,
          nextFlagSweepOffset,
          nextCondstoreAfterUid,
          nextCondstoreTargetModseq,
          condstoreSynced,
          nextCondstoreFullSweep,
          hasMore:
            hasMore ||
            abortedEarly ||
            stoppedForByteBudget ||
            stoppedForTimeBudget ||
            flagSweepIncomplete ||
            condstoreHasNewerModseq,
        },
        connectionReusable: !abortedEarly && !stoppedForTimeBudget && reader.isUsable(),
      };
    }
  }

  /**
   * Pushes read/unread, flag/star, and folder move changes to an IMAP server (#13642).
   * Uses RFC 6851 `UID MOVE` when advertised, falling back to `UID COPY` + `UID STORE +FLAGS (\Deleted)` + `EXPUNGE`.
   */
  async applyThreadChanges(
    config: WebmailImapSmtpConfig,
    secret: WebmailImapSmtpSecret,
    request: WebmailWritebackRequest,
  ): Promise<WebmailWritebackResult> {
    this.assertConfig(config);
    assertNoControlChars(secret.username, 'IMAP username');
    assertNoControlChars(secret.password, 'IMAP password');
    const overallDeadline = Date.now() + this.syncCeilingMs;
    const socket = await this.connectFn({
      host: config.imapHost,
      port: config.imapPort,
      mode: 'implicit',
      timeoutMs: Math.max(1, Math.min(this.timeoutMs, overallDeadline - Date.now())),
      ...this.tlsTestOverrides,
    });
    const reader = new LineSocketReader(socket, this.timeoutMs, overallDeadline);
    let tagSeq = 1;
    const nextTag = () => `W${String(tagSeq++).padStart(3, '0')}`;
    try {
      const caps = await this.loginAndCapabilities(socket, reader, nextTag, secret);
      const result = await this.applyThreadChangesOnConnection(
        socket,
        reader,
        nextTag,
        { supportsMove: caps.supportsMove, supportsUidPlus: caps.supportsUidPlus },
        request,
      );
      if (reader.isUsable()) {
        socket.write(`${nextTag()} LOGOUT\r\n`);
      }
      return result;
    } finally {
      reader.dispose();
      socket.destroy();
    }
  }

  private async applyThreadChangesOnConnection(
    socket: tls.TLSSocket,
    reader: LineSocketReader,
    nextTag: () => string,
    caps: { supportsMove: boolean; supportsUidPlus: boolean },
    request: WebmailWritebackRequest,
  ): Promise<WebmailWritebackResult> {
    const moveTo = request.moveTo ?? null;
    if (moveTo) {
      assertNoControlChars(moveTo.providerFolderId, 'IMAP target folder');
    }

    const byFolder = new Map<string, WebmailWritebackRequest['messages'][number][]>();
    let hasDeferredMessages = false;
    let hasUnlocatedMovedMessages = false;
    for (const msg of request.messages) {
      if (msg.providerUid == null || !Number.isSafeInteger(msg.providerUid) || msg.providerUid <= 0) {
        hasDeferredMessages = true;
        continue;
      }
      assertNoControlChars(msg.providerFolderId, 'IMAP source folder');
      const group = byFolder.get(msg.providerFolderId);
      if (group) group.push(msg);
      else byFolder.set(msg.providerFolderId, [msg]);
    }

    const movedMessages: WebmailWritebackMovedMessage[] = [];
    const parseSelectUidvalidity = (lines: readonly string[]): number | null => {
      for (const line of lines) {
        const uv = /\[UIDVALIDITY\s+(\d+)\]/i.exec(line);
        if (uv?.[1]) {
          const n = Number(uv[1]);
          if (Number.isSafeInteger(n) && n > 0) return n;
        }
      }
      return null;
    };
    const selectFolderChecked = async (
      folderName: string,
      expectedUidvalidity: number | null | undefined,
      movePass?: { flagsApplied: boolean },
    ): Promise<number> => {
      const baseDetails = {
        movedMessages,
        ...(movePass ? { failedMoveOnly: true, flagsApplied: movePass.flagsApplied } : {}),
      };
      if (expectedUidvalidity == null || !Number.isSafeInteger(expectedUidvalidity) || expectedUidvalidity <= 0) {
        throw new DomainError('MAILBOX_UIDVALIDITY_MISMATCH', 503, `Missing stored UIDVALIDITY for ${folderName}`, {
          permanent: false,
          ...baseDetails,
        });
      }
      reader.setOperationTimeout(this.timeoutMs);
      const selectTag = nextTag();
      socket.write(`${selectTag} SELECT ${escapeImapQuoted(folderName)}\r\n`);
      const selectRes = await readImapTagged(reader, selectTag);
      if (selectRes.status !== 'OK') {
        const permanent = /NONEXISTENT|TRYCREATE|doesn't exist/i.test(selectRes.taggedLine);
        throw new DomainError('MAILBOX_WRITEBACK_FAILED', 503, `IMAP SELECT failed for ${folderName}`, {
          permanent,
          ...baseDetails,
        });
      }
      const serverUidvalidity = parseSelectUidvalidity([...selectRes.untagged, selectRes.taggedLine]);
      if (serverUidvalidity === null || serverUidvalidity !== expectedUidvalidity) {
        throw new DomainError('MAILBOX_UIDVALIDITY_MISMATCH', 503, `IMAP UIDVALIDITY changed for ${folderName}`, {
          permanent: false,
          ...baseDetails,
        });
      }
      return serverUidvalidity;
    };
    const fetchUidMetadata = async (
      uid: number,
    ): Promise<{ size: number; internalDate: string } | null> => {
      reader.setOperationTimeout(this.timeoutMs);
      const tag = nextTag();
      socket.write(`${tag} UID FETCH ${uid} (RFC822.SIZE INTERNALDATE)\r\n`);
      const res = await readImapTagged(reader, tag);
      if (res.status !== 'OK') return null;
      for (const line of res.untagged) {
        const sizeMatch = /\bRFC822\.SIZE\s+(\d+)\b/i.exec(line);
        const dateMatch = /\bINTERNALDATE\s+"([^"]+)"/i.exec(line);
        if (sizeMatch?.[1] && dateMatch?.[1]) {
          const size = Number(sizeMatch[1]);
          if (Number.isSafeInteger(size) && size >= 0) {
            return { size, internalDate: dateMatch[1] };
          }
        }
      }
      return null;
    };
    const findUidInTargetByMessageId = async (
      targetFolder: string,
      rfcMessageId: string | null | undefined,
      sourceMeta: { size: number; internalDate: string } | null,
    ): Promise<{ uidvalidity: string; dstUid: number } | null> => {
      if (!rfcMessageId || /[\r\n\0]/.test(rfcMessageId) || !sourceMeta) return null;
      reader.setOperationTimeout(this.timeoutMs);
      const selTag = nextTag();
      socket.write(`${selTag} EXAMINE ${escapeImapQuoted(targetFolder)}\r\n`);
      const selRes = await readImapTagged(reader, selTag);
      if (selRes.status !== 'OK') return null;
      const uv = parseSelectUidvalidity([...selRes.untagged, selRes.taggedLine]);
      if (uv === null) return null;
      const uids = new Set<number>();
      reader.setOperationTimeout(this.timeoutMs);
      const searchTag = nextTag();
      socket.write(`${searchTag} UID SEARCH HEADER Message-ID ${escapeImapQuoted(rfcMessageId)}\r\n`);
      const searchRes = await reader.readSearchTagged(searchTag, uids);
      if (searchRes.status !== 'OK' || uids.size === 0) return null;
      const candidates = [...uids].filter((u) => Number.isSafeInteger(u) && u > 0).sort((a, b) => b - a).slice(0, 20);
      for (const candidateUid of candidates) {
        const meta = await fetchUidMetadata(candidateUid);
        if (meta && meta.size === sourceMeta.size && meta.internalDate === sourceMeta.internalDate) {
          return { uidvalidity: String(uv), dstUid: candidateUid };
        }
      }
      return null;
    };
    const applyFlagStoreBatch = async (
      uids: readonly number[],
      flag: '\\Seen' | '\\Flagged',
      on: boolean,
    ): Promise<void> => {
      if (uids.length === 0) return;
      const op = on ? '+FLAGS.SILENT' : '-FLAGS.SILENT';
      const CHUNK_SIZE = 100;
      const uniqueUids = [...new Set(uids)];
      for (let i = 0; i < uniqueUids.length; i += CHUNK_SIZE) {
        const chunk = uniqueUids.slice(i, i + CHUNK_SIZE);
        reader.setOperationTimeout(this.timeoutMs);
        const tag = nextTag();
        socket.write(`${tag} UID STORE ${chunk.join(',')} ${op} (${flag})\r\n`);
        const res = await readImapTagged(reader, tag);
        if (res.status !== 'OK') {
          const permanent = res.status === 'NO' && /READ-ONLY|NOPERM|permission/i.test(res.taggedLine);
          throw new DomainError('MAILBOX_WRITEBACK_FAILED', 503, `IMAP STORE ${flag} failed`, {
            permanent,
            movedMessages,
          });
        }
      }
    };

    // Pass 1: apply ALL read/flag updates in batched UID STORE chunks (and mirror to duplicate UID aliases)
    // BEFORE any move so a permanent move failure never discards read/star changes (#13642).
    if (request.isRead != null || request.isFlagged != null) {
      for (const [folderName, msgs] of byFolder) {
        const expectedUv = msgs[0]?.expectedUidvalidity ?? null;
        await selectFolderChecked(folderName, expectedUv);
        if (request.isRead != null) {
          const readUids = msgs.filter((m) => m.eligibleForRead !== false).map((m) => m.providerUid!);
          await applyFlagStoreBatch(readUids, '\\Seen', request.isRead);
        }
        if (request.isFlagged != null) {
          const flagUids = msgs.map((m) => m.providerUid!);
          await applyFlagStoreBatch(flagUids, '\\Flagged', request.isFlagged);
        }
      }

      const dupByFolder = new Map<
        string,
        Array<{ uid: number; expectedUidvalidity: number | null | undefined; applyRead: boolean }>
      >();
      for (const msg of request.messages) {
        const applyRead = request.isRead != null && msg.eligibleForRead !== false;
        if (!applyRead && request.isFlagged == null) continue;
        for (const dup of msg.duplicateUids ?? []) {
          assertNoControlChars(dup.providerFolderId, 'IMAP duplicate folder');
          const list = dupByFolder.get(dup.providerFolderId) ?? [];
          list.push({ uid: dup.uid, expectedUidvalidity: dup.expectedUidvalidity, applyRead });
          dupByFolder.set(dup.providerFolderId, list);
        }
      }
      for (const [dupFolder, dups] of dupByFolder) {
        await selectFolderChecked(dupFolder, dups[0]?.expectedUidvalidity ?? null);
        if (request.isRead != null) {
          const readDupUids = dups.filter((d) => d.applyRead).map((d) => d.uid);
          await applyFlagStoreBatch(readDupUids, '\\Seen', request.isRead);
        }
        if (request.isFlagged != null) {
          const flagDupUids = dups.map((d) => d.uid);
          await applyFlagStoreBatch(flagDupUids, '\\Flagged', request.isFlagged);
        }
      }
    }

    // Pass 2: execute moves after all flag updates have succeeded.
    if (moveTo) {
      const flagsApplied = !hasDeferredMessages && (request.isRead != null || request.isFlagged != null);
      let catchFlagsApplied = caps.supportsMove && flagsApplied;
      try {
        const foldersToMove: Array<{
          folderName: string;
          expectedUv: number | null;
          moveMsgs: WebmailWritebackRequest['messages'][number][];
        }> = [];
        for (const [folderName, msgs] of byFolder) {
          const moveMsgs = msgs.filter(
            (m) =>
              m.eligibleForMove !== false &&
              (m.folderKind !== 'sent' || moveTo.folderKind === 'trash' || moveTo.folderKind === 'spam'),
          );
          if (moveMsgs.length === 0) continue;
          foldersToMove.push({ folderName, expectedUv: msgs[0]?.expectedUidvalidity ?? null, moveMsgs });
        }
        for (let fIdx = 0; fIdx < foldersToMove.length; fIdx += 1) {
        const { folderName, expectedUv, moveMsgs } = foldersToMove[fIdx]!;
        const hasLaterFolder = fIdx < foldersToMove.length - 1;
        // On UIDPLUS fallback (!supportsMove), a later message may reuse a stale target copy that
        // has not received Pass-1 flags yet, so keep flagsApplied false on source SELECT failure.
        await selectFolderChecked(folderName, expectedUv, {
          flagsApplied: caps.supportsMove && flagsApplied,
        });

        for (let mIdx = 0; mIdx < moveMsgs.length; mIdx += 1) {
          const msg = moveMsgs[mIdx]!;
          const hasLaterMoveMsg = hasLaterFolder || mIdx < moveMsgs.length - 1;
          const uid = msg.providerUid!;
          if (!caps.supportsMove) {
            catchFlagsApplied = false;
          }
          if (folderName === moveTo.providerFolderId) {
            movedMessages.push({
              messageId: msg.messageId,
              providerUid: uid,
              destinationUidvalidity: expectedUv !== null ? String(expectedUv) : null,
            });
            continue;
          }

          const sourceMeta = msg.rfcMessageId ? await fetchUidMetadata(uid) : null;

          if (caps.supportsMove) {
            reader.setOperationTimeout(this.timeoutMs);
            const moveTag = nextTag();
            socket.write(`${moveTag} UID MOVE ${uid} ${escapeImapQuoted(moveTo.providerFolderId)}\r\n`);
            const moveRes = await readImapTagged(reader, moveTag);
            if (moveRes.status !== 'OK') {
              const permanent = /TRYCREATE|NONEXISTENT|doesn't exist/i.test(moveRes.taggedLine);
              throw new DomainError('MAILBOX_WRITEBACK_FAILED', 503, 'IMAP UID MOVE failed', {
                permanent,
                failedMoveOnly: true,
                flagsApplied,
                movedMessages,
              });
            }
            let copyUid = parseImapCopyUid([...moveRes.untagged, moveRes.taggedLine], uid);
            const canSearchTarget =
              !copyUid && Boolean(msg.rfcMessageId && !/[\r\n\0]/.test(msg.rfcMessageId) && sourceMeta);
            const needsReselect = canSearchTarget && mIdx < moveMsgs.length - 1;
            if (canSearchTarget) {
              copyUid = await findUidInTargetByMessageId(
                moveTo.providerFolderId,
                msg.rfcMessageId,
                sourceMeta,
              );
            }
            if (copyUid) {
              movedMessages.push({
                messageId: msg.messageId,
                providerUid: copyUid.dstUid,
                destinationUidvalidity: copyUid.uidvalidity,
              });
            } else {
              // Without COPYUID or Message-ID fallback confirmation, the move already succeeded on
              // the server; track it separately from unattempted moves so multi-page threads keep
              // paginating instead of stalling on page 1 until retries exhaust (#14406).
              hasUnlocatedMovedMessages = true;
            }
            if (needsReselect) {
              await selectFolderChecked(folderName, expectedUv, { flagsApplied });
            }
          } else {
            // Never issue bare EXPUNGE without UIDPLUS: it would permanently delete unrelated \Deleted mail.
            if (!caps.supportsUidPlus) {
              throw new DomainError(
                'MAILBOX_WRITEBACK_FAILED',
                503,
                'IMAP server lacks MOVE and UIDPLUS capabilities',
                { permanent: true, failedMoveOnly: true, flagsApplied, movedMessages },
              );
            }

            const uidPlusFlagsApplied = !hasLaterMoveMsg && flagsApplied;
            let copyUid = await findUidInTargetByMessageId(
              moveTo.providerFolderId,
              msg.rfcMessageId,
              sourceMeta,
            );
            if (copyUid) {
              // When reusing an existing copy in the target folder, Pass 1 only updated the source UID;
              // apply newly requested flags to the destination copy before expunging the source (#13642).
              const applyTargetRead = request.isRead != null && msg.eligibleForRead !== false;
              if (applyTargetRead || request.isFlagged != null) {
                const targetUv = Number(copyUid.uidvalidity);
                // Keep flagsApplied false here so a failure before updating the reused copy does not ack
                // and skip re-applying read/star flags on the target copy during retry.
                await selectFolderChecked(moveTo.providerFolderId, targetUv, { flagsApplied: false });
                if (applyTargetRead && request.isRead != null) {
                  await applyFlagStoreBatch([copyUid.dstUid], '\\Seen', request.isRead);
                }
                if (request.isFlagged != null) {
                  await applyFlagStoreBatch([copyUid.dstUid], '\\Flagged', request.isFlagged);
                }
              }
              catchFlagsApplied = uidPlusFlagsApplied;
              await selectFolderChecked(folderName, expectedUv, {
                flagsApplied: uidPlusFlagsApplied,
              });
            } else {
              await selectFolderChecked(folderName, expectedUv, { flagsApplied: false });
              reader.setOperationTimeout(this.timeoutMs);
              const copyTag = nextTag();
              socket.write(`${copyTag} UID COPY ${uid} ${escapeImapQuoted(moveTo.providerFolderId)}\r\n`);
              const copyRes = await readImapTagged(reader, copyTag);
              if (copyRes.status !== 'OK') {
                const permanent = /TRYCREATE|NONEXISTENT|doesn't exist/i.test(copyRes.taggedLine);
                throw new DomainError('MAILBOX_WRITEBACK_FAILED', 503, 'IMAP UID COPY failed', {
                  permanent,
                  failedMoveOnly: true,
                  flagsApplied: uidPlusFlagsApplied,
                  movedMessages,
                });
              }
              catchFlagsApplied = uidPlusFlagsApplied;
              copyUid = parseImapCopyUid([...copyRes.untagged, copyRes.taggedLine], uid);
              if (!copyUid && msg.rfcMessageId && sourceMeta) {
                copyUid = await findUidInTargetByMessageId(
                  moveTo.providerFolderId,
                  msg.rfcMessageId,
                  sourceMeta,
                );
                await selectFolderChecked(folderName, expectedUv, {
                  flagsApplied: uidPlusFlagsApplied,
                });
              }
            }

            reader.setOperationTimeout(this.timeoutMs);
            const delTag = nextTag();
            socket.write(`${delTag} UID STORE ${uid} +FLAGS.SILENT (\\Deleted)\r\n`);
            const delRes = await readImapTagged(reader, delTag);
            if (delRes.status !== 'OK') {
              throw new DomainError('MAILBOX_WRITEBACK_FAILED', 503, 'IMAP STORE \\Deleted failed', {
                permanent: false,
                failedMoveOnly: true,
                flagsApplied: uidPlusFlagsApplied,
                movedMessages,
              });
            }

            reader.setOperationTimeout(this.timeoutMs);
            const expTag = nextTag();
            socket.write(`${expTag} UID EXPUNGE ${uid}\r\n`);
            const expRes = await readImapTagged(reader, expTag);
            if (expRes.status !== 'OK') {
              throw new DomainError('MAILBOX_WRITEBACK_FAILED', 503, 'IMAP UID EXPUNGE failed', {
                permanent: false,
                failedMoveOnly: true,
                flagsApplied: uidPlusFlagsApplied,
                movedMessages,
              });
            }

            if (copyUid) {
              movedMessages.push({
                messageId: msg.messageId,
                providerUid: copyUid.dstUid,
                destinationUidvalidity: copyUid.uidvalidity,
              });
            } else {
              hasUnlocatedMovedMessages = true;
            }
          }
        }
      }
      } catch (error) {
        if (error instanceof DomainError && Array.isArray(error.details?.movedMessages)) {
          throw error;
        }
        if (movedMessages.length > 0) {
          if (error instanceof DomainError) {
            throw new DomainError(error.code, error.status, error.message, {
              ...error.details,
              failedMoveOnly: true,
              flagsApplied: catchFlagsApplied,
              movedMessages,
            });
          }
          throw new DomainError(
            'MAILBOX_WRITEBACK_FAILED',
            503,
            error instanceof Error ? error.message : 'IMAP writeback failed',
            { permanent: false, failedMoveOnly: true, flagsApplied: catchFlagsApplied, movedMessages },
          );
        }
        throw error;
      }
    }

    return {
      movedMessages,
      ...(hasDeferredMessages ? { hasDeferredMessages: true } : {}),
      ...(hasUnlocatedMovedMessages ? { hasUnlocatedMovedMessages: true } : {}),
    };
  }

  /** SMTP does not guarantee idempotent sent-folder lookup; worker must mark crashed sends ambiguous. */
  async findSentByRfcMessageId(): Promise<WebmailSentLookupResult> {
    return { kind: 'unsupported' };
  }
}
