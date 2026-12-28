// SPDX-License-Identifier: AGPL-3.0-only
// Hardened IMAP (IMAPS 993) and SMTP (SMTPS 465 / STARTTLS 587) connector for Ludy Mail (#13414, ADR-0071).
//
// Security invariants:
// - Every TCP/TLS connection goes strictly through @ludy/kernel-runtime `guardedTlsConnect`:
//   DNS-pinned public IP check across all resolver answers, TLS 1.2+, rejectUnauthorized: true, SNI servername,
//   and ports restricted to {993, 465, 587} (cleartext IMAP 143 and unencrypted SMTP 25 are refused).
// - All protocol inputs (usernames, addresses, folder names) reject CR/LF/NUL control characters.
// - Every socket read enforces a single bounded deadline and line-buffer byte cap.
import { StringDecoder } from 'node:string_decoder';
import type tls from 'node:tls';
import { DomainError, EgressError, guardedTlsConnect, type GuardedTlsOptions } from '@ludy/kernel-runtime';
import type {
  WebmailFolderKind,
  WebmailFolderSummary,
  WebmailImapSmtpConfig,
  WebmailImapSmtpSecret,
  WebmailRawSendInput,
  WebmailRawSendResult,
} from './webmail-types.ts';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_LINE_BYTES = 65_536;
const MAX_LIST_FOLDERS = 200;

export type GuardedTlsConnectFn = typeof guardedTlsConnect;

export interface ImapSmtpConnectorOptions {
  timeoutMs?: number;
  connectFn?: GuardedTlsConnectFn;
  // Tests only: forwarded to guardedTlsConnect (e.g. test resolver, anyPort, test CA).
  tlsTestOverrides?: Pick<GuardedTlsOptions, 'resolve' | 'allowed' | 'anyPort' | 'tlsOptions'>;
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

function escapeImapQuoted(value: string): string {
  assertNoControlChars(value, 'IMAP argument');
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

class LineSocketReader {
  private readonly socket: tls.TLSSocket;
  private readonly deadline: number;
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private closed = false;
  private error: Error | null = null;
  private waiter: (() => void) | null = null;

  constructor(socket: tls.TLSSocket, deadline: number) {
    this.socket = socket;
    this.deadline = deadline;
    this.socket.on('data', this.onData);
    this.socket.on('error', this.onError);
    this.socket.on('close', this.onClose);
  }

  private wake() {
    const fn = this.waiter;
    this.waiter = null;
    fn?.();
  }

  private readonly onData = (chunk: Buffer) => {
    this.buffer += this.decoder.write(chunk);
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_LINE_BYTES * 4) {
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
    this.buffer += this.decoder.end();
    this.closed = true;
    this.wake();
  };

  dispose(): void {
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('error', this.onError);
    this.socket.removeListener('close', this.onClose);
  }

  async nextLine(): Promise<string> {
    for (;;) {
      const nl = this.buffer.indexOf('\n');
      if (nl !== -1) {
        const line = this.buffer.slice(0, nl).replace(/\r$/, '');
        this.buffer = this.buffer.slice(nl + 1);
        if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
          throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'Mail server line exceeded size limit');
        }
        return line;
      }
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
  }
}

async function readImapTagged(reader: LineSocketReader, tag: string): Promise<{ status: string; untagged: string[] }> {
  const untagged: string[] = [];
  for (let i = 0; i < 1000; i += 1) {
    const line = await reader.nextLine();
    if (line.startsWith(`${tag} `)) {
      const rest = line.slice(tag.length + 1);
      const status = rest.split(/\s+/, 1)[0]?.toUpperCase() ?? '';
      return { status, untagged };
    }
    untagged.push(line);
  }
  throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'IMAP server sent too many untagged lines');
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

function classifyImapFolder(flags: string, name: string): { kind: WebmailFolderKind; sortOrder: number } {
  const lowerFlags = flags.toLowerCase();
  const lowerName = name.trim().toLowerCase();
  if (lowerName === 'inbox') return { kind: 'inbox', sortOrder: 10 };
  if (lowerFlags.includes('\\sent') || lowerName === 'sent' || lowerName === 'sent items') return { kind: 'sent', sortOrder: 20 };
  if (lowerFlags.includes('\\drafts') || lowerName === 'drafts') return { kind: 'drafts', sortOrder: 30 };
  if (lowerFlags.includes('\\archive') || lowerName === 'archive') return { kind: 'archive', sortOrder: 40 };
  if (lowerFlags.includes('\\junk') || lowerName === 'spam' || lowerName === 'junk') return { kind: 'spam', sortOrder: 50 };
  if (lowerFlags.includes('\\trash') || lowerName === 'trash' || lowerName === 'deleted items') return { kind: 'trash', sortOrder: 60 };
  return { kind: 'custom', sortOrder: 100 };
}

function parseImapListLine(line: string): { flags: string; name: string } | null {
  const match = /^\* LIST \(([^)]*)\) (?:"(?:\\.|[^"])*"|NIL) (?:"((?:\\.|[^"])*)"|(\S+))$/i.exec(line);
  if (!match) return null;
  const flags = match[1] ?? '';
  const rawName = match[2] !== undefined ? match[2].replace(/\\(["\\])/g, '$1') : (match[3] ?? '');
  if (!rawName) return null;
  return { flags, name: rawName };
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

export class LudyMailImapSmtpConnector {
  readonly provider = 'imap_smtp' as const;
  private readonly timeoutMs: number;
  private readonly connectFn: GuardedTlsConnectFn;
  private readonly tlsTestOverrides: ImapSmtpConnectorOptions['tlsTestOverrides'];

  constructor(options: ImapSmtpConnectorOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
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

  /** Verifies IMAP credentials over DNS-pinned IMAPS 993 and returns discovered mailbox folders. */
  async verifyAndListFolders(
    config: WebmailImapSmtpConfig,
    secret: WebmailImapSmtpSecret,
  ): Promise<WebmailFolderSummary[]> {
    this.assertConfig(config);
    assertNoControlChars(secret.username, 'IMAP username');
    assertNoControlChars(secret.password, 'IMAP password');

    const deadline = Date.now() + this.timeoutMs;
    const socket = await this.connectFn({
      host: config.imapHost,
      port: config.imapPort,
      mode: 'implicit',
      timeoutMs: this.timeoutMs,
      ...this.tlsTestOverrides,
    });
    const reader = new LineSocketReader(socket, deadline);
    try {
      const greeting = await reader.nextLine();
      if (!greeting.toUpperCase().startsWith('* OK')) {
        throw new DomainError('MAILBOX_AUTH_FAILED', 503, 'Unexpected IMAP server greeting');
      }
      socket.write(`A001 LOGIN ${escapeImapQuoted(secret.username)} ${escapeImapQuoted(secret.password)}\r\n`);
      const login = await readImapTagged(reader, 'A001');
      if (login.status !== 'OK') {
        throw new DomainError('MAILBOX_AUTH_FAILED', 401, 'IMAP login rejected by server');
      }
      socket.write('A002 LIST "" "*"\r\n');
      const list = await readImapTagged(reader, 'A002');
      if (list.status !== 'OK') {
        throw new DomainError('MAILBOX_SYNC_FAILED', 503, 'IMAP LIST command failed');
      }
      socket.write('A003 LOGOUT\r\n');

      const folders: WebmailFolderSummary[] = [];
      let customSort = 100;
      for (const line of list.untagged) {
        if (folders.length >= MAX_LIST_FOLDERS) break;
        const parsed = parseImapListLine(line);
        if (!parsed || parsed.flags.toLowerCase().includes('\\noselect')) continue;
        const cls = classifyImapFolder(parsed.flags, parsed.name);
        folders.push({
          providerFolderId: parsed.name.slice(0, 256),
          name: parsed.name.slice(0, 200),
          kind: cls.kind,
          sortOrder: cls.kind === 'custom' ? customSort++ : cls.sortOrder,
        });
      }
      return folders.sort((a, b) => a.sortOrder - b.sortOrder);
    } finally {
      reader.dispose();
      socket.destroy();
    }
  }

  /** Verifies SMTP credentials over DNS-pinned SMTPS 465 or STARTTLS 587. */
  async verifySmtp(config: WebmailImapSmtpConfig, secret: WebmailImapSmtpSecret): Promise<void> {
    this.assertConfig(config);
    const user = secret.smtpUsername ?? secret.username;
    const pass = secret.smtpPassword ?? secret.password;
    assertNoControlChars(user, 'SMTP username');
    assertNoControlChars(pass, 'SMTP password');

    const deadline = Date.now() + this.timeoutMs;
    const mode = config.smtpPort === 465 ? 'implicit' : 'starttls';
    const socket = await this.connectFn({
      host: config.smtpHost,
      port: config.smtpPort,
      mode,
      timeoutMs: this.timeoutMs,
      ...this.tlsTestOverrides,
    });
    const reader = new LineSocketReader(socket, deadline);
    try {
      if (mode === 'implicit') {
        const greet = await readSmtpResponse(reader);
        if (greet.code !== 220) {
          throw new DomainError('MAILBOX_AUTH_FAILED', 503, `Unexpected SMTPS greeting ${greet.code}`);
        }
      }
      socket.write('EHLO ludy.local\r\n');
      const ehlo = await readSmtpResponse(reader);
      if (ehlo.code !== 250) {
        throw new DomainError('MAILBOX_AUTH_FAILED', 503, `SMTP EHLO failed (${ehlo.code})`);
      }
      const authPlain = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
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

    const deadline = Date.now() + this.timeoutMs;
    const mode = config.smtpPort === 465 ? 'implicit' : 'starttls';
    const socket = await this.connectFn({
      host: config.smtpHost,
      port: config.smtpPort,
      mode,
      timeoutMs: this.timeoutMs,
      ...this.tlsTestOverrides,
    });
    const reader = new LineSocketReader(socket, deadline);
    try {
      if (mode === 'implicit') {
        const greet = await readSmtpResponse(reader);
        if (greet.code !== 220) {
          throw new DomainError('MAILBOX_SEND_FAILED', 503, `Unexpected SMTPS greeting ${greet.code}`);
        }
      }
      socket.write('EHLO ludy.local\r\n');
      const ehlo = await readSmtpResponse(reader);
      if (ehlo.code !== 250) {
        throw new DomainError('MAILBOX_SEND_FAILED', 503, `SMTP EHLO failed (${ehlo.code})`);
      }
      const authPlain = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
      socket.write(`AUTH PLAIN ${authPlain}\r\n`);
      const authRes = await readSmtpResponse(reader);
      if (authRes.code !== 235) {
        throw new DomainError('MAILBOX_AUTH_FAILED', 401, 'SMTP authentication rejected by server');
      }
      socket.write(`MAIL FROM:<${fromAddress}>\r\n`);
      const mailFrom = await readSmtpResponse(reader);
      if (mailFrom.code !== 250) {
        throw new DomainError('MAILBOX_SEND_FAILED', 503, `SMTP MAIL FROM rejected (${mailFrom.code})`);
      }
      for (const rcpt of recipients) {
        socket.write(`RCPT TO:<${rcpt}>\r\n`);
        const rcptRes = await readSmtpResponse(reader);
        if (rcptRes.code !== 250 && rcptRes.code !== 251) {
          throw new DomainError('MAILBOX_SEND_FAILED', 503, `SMTP RCPT TO rejected (${rcptRes.code})`);
        }
      }
      socket.write('DATA\r\n');
      const dataStart = await readSmtpResponse(reader);
      if (dataStart.code !== 354) {
        throw new DomainError('MAILBOX_SEND_FAILED', 503, `SMTP DATA rejected (${dataStart.code})`);
      }
      socket.write(`${stuffed}\r\n.\r\n`);
      const dataDone = await readSmtpResponse(reader);
      if (dataDone.code !== 250) {
        throw new DomainError('MAILBOX_SEND_FAILED', 503, `SMTP message delivery failed (${dataDone.code})`);
      }
      socket.write('QUIT\r\n');
      return {
        providerMessageId: extractHeaderMessageId(input.rawRfc822) ?? `smtp-${Date.now()}`,
        providerThreadId: input.providerThreadId ?? null,
      };
    } finally {
      reader.dispose();
      socket.destroy();
    }
  }
}
