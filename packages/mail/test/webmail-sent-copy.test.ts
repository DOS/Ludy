// SPDX-License-Identifier: AGPL-3.0-only
// The copy of a sent email in the mailbox's own Sent folder (#13942), against a fake SMTP and a fake IMAP server.
import { EventEmitter } from 'node:events';
import type tls from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LudyMailImapSmtpConnector } from '../src/index.ts';

const CONFIG = { imapHost: 'imap.example.com', imapPort: 993, smtpHost: 'smtp.example.com', smtpPort: 587 } as const;
const SECRET = { kind: 'imap_smtp', username: 'u@example.com', password: 'secret-pw' } as const;
const RAW = [
  'From: u@example.com',
  'To: khach@example.com',
  'Subject: Bao gia',
  'Message-ID: <m1@example.com>',
  '',
  'Chào anh',
  '.một dòng bắt đầu bằng dấu chấm',
  '',
].join('\r\n');

type Emit = (data: string) => void;

/** A socket that hands whole lines to `onLine`; `takeLiteral` makes it swallow that many bytes first. */
const fakeSocket = (greeting: string | null, onLine: (line: string, emit: Emit, takeLiteral: (bytes: number) => void) => void) => {
  const ee = new EventEmitter();
  const lines: string[] = [];
  const literals: string[] = [];
  let pending: Buffer = Buffer.alloc(0);
  let literalBytes = 0;
  let greeted = false;
  const emit: Emit = (data) => queueMicrotask(() => ee.emit('data', Buffer.from(data, 'utf8')));
  ee.on('newListener', (event: string | symbol) => {
    if (event !== 'data' || greeted || greeting === null) return;
    greeted = true;
    emit(greeting);
  });
  const socket = Object.assign(ee, {
    write(chunk: string | Uint8Array): boolean {
      pending = Buffer.concat([pending, Buffer.from(chunk as Uint8Array)]);
      for (;;) {
        if (literalBytes > 0) {
          if (pending.length < literalBytes) return true;
          literals.push(pending.subarray(0, literalBytes).toString('utf8'));
          pending = pending.subarray(literalBytes);
          literalBytes = 0;
        }
        const idx = pending.indexOf('\r\n');
        if (idx === -1) return true;
        const line = pending.subarray(0, idx).toString('utf8');
        pending = pending.subarray(idx + 2);
        lines.push(line);
        onLine(line, emit, (bytes) => {
          literalBytes = bytes;
        });
      }
    },
    destroy(): void {
      ee.emit('close');
    },
  });
  return { socket: socket as unknown as tls.TLSSocket, lines, literals };
};

interface ImapScript {
  folders?: string[];
  /** SEARCH results, one per search; the last one repeats. */
  searches?: string[];
  search?: 'NO';
  append?: 'NO' | 'NO_AFTER_LITERAL';
  login?: 'NO';
}

const setup = (script: ImapScript = {}, smtpFinal = '250 queued') => {
  const smtp = fakeSocket(null, (line, emit) => {
    if (line.startsWith('EHLO')) emit('250 ok\r\n');
    else if (line.startsWith('AUTH')) emit('235 ok\r\n');
    else if (line === 'DATA') emit('354 go\r\n');
    else if (line === '.') emit(`${smtpFinal}\r\n`);
    else if (/^(MAIL FROM|RCPT TO)/.test(line)) emit('250 ok\r\n');
  });
  let appendTag: string | null = null;
  let searchNo = 0;
  const imap = fakeSocket('* OK ready\r\n', (line, emit, takeLiteral) => {
    if (appendTag !== null && line === '') {
      emit(script.append === 'NO_AFTER_LITERAL' ? `${appendTag} NO over quota\r\n` : `* 5 EXISTS\r\n${appendTag} OK done\r\n`);
      appendTag = null;
      return;
    }
    const [tag = '', cmd = '', ...rest] = line.split(' ');
    if (cmd === 'LOGIN') emit(`${tag} ${script.login ?? 'OK'} login\r\n`);
    else if (cmd === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
    else if (cmd === 'LIST') {
      const rows = script.folders ?? ['() "." INBOX', '() "." INBOX.Sent'];
      emit(`${rows.map((row) => `* LIST ${row}\r\n`).join('')}${tag} OK done\r\n`);
    } else if (cmd === 'EXAMINE') emit(`* 4 EXISTS\r\n${tag} OK [READ-ONLY] done\r\n`);
    else if (cmd === 'UID' && rest[0] === 'SEARCH') {
      const answers = script.searches ?? [''];
      const uids = answers[Math.min(searchNo, answers.length - 1)] ?? '';
      searchNo += 1;
      emit(script.search === 'NO' ? `${tag} NO cannot search\r\n` : `* SEARCH${uids ? ` ${uids}` : ''}\r\n${tag} OK done\r\n`);
    } else if (cmd === 'APPEND') {
      if (script.append === 'NO') {
        emit(`${tag} NO [TRYCREATE] refused\r\n`);
        return;
      }
      appendTag = tag;
      takeLiteral(Number(/\{(\d+)\}$/.exec(line)?.[1]));
      emit('+ ready\r\n');
    }
  });
  const hosts: string[] = [];
  const connector = new LudyMailImapSmtpConnector({
    timeoutMs: 1000,
    sentCopyRecheckMs: 0,
    connectFn: (async (opts: { host: string }) => {
      hosts.push(opts.host);
      return opts.host === CONFIG.smtpHost ? smtp.socket : imap.socket;
    }) as never,
  });
  const send = (over: { rawRfc822?: string; providerThreadId?: string } = {}) =>
    connector.sendRaw(CONFIG, SECRET, {
      fromAddress: 'u@example.com',
      recipients: ['khach@example.com', 'an@example.com'],
      rawRfc822: RAW,
      ...over,
    });
  return { send, smtp, imap, hosts, appends: () => imap.lines.filter((line) => line.includes(' APPEND ')) };
};

describe('copy of a sent email in the IMAP Sent folder (#13942)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('saves one read copy, byte for byte, in the Sent folder after SMTP accepts the email', async () => {
    const { send, imap, appends, hosts } = setup();
    expect(await send()).toEqual({ providerMessageId: 'm1@example.com', providerThreadId: 'imap-msg:m1@example.com' });
    expect(hosts).toEqual(['smtp.example.com', 'imap.example.com']);
    expect(appends()).toHaveLength(1);
    expect(appends()[0]).toContain(`APPEND "INBOX.Sent" (\\Seen) {${Buffer.byteLength(RAW, 'utf8')}}`);
    // No SMTP dot-stuffing in the copy.
    expect(imap.literals).toEqual([RAW]);
    // The folder is only opened read-only, and looked at twice.
    expect(imap.lines.some((line) => / SELECT /.test(line))).toBe(false);
    expect(imap.lines.filter((line) => line.includes('SEARCH HEADER Message-ID "m1@example.com"'))).toHaveLength(2);
  });

  it('keeps the conversation of a reply', async () => {
    const { send } = setup();
    expect((await send({ providerThreadId: 'imap:INBOX:1:7' })).providerThreadId).toBe('imap:INBOX:1:7');
  });

  it('adds no second copy when the server filed one, at once, a moment later or in another Sent folder', async () => {
    const atOnce = setup({ searches: ['12'] });
    await atOnce.send();
    expect(atOnce.appends()).toEqual([]);

    const later = setup({ searches: ['', '12'] });
    await later.send();
    expect(later.appends()).toEqual([]);

    const other = setup({ folders: ['() "/" INBOX', '() "/" Sent', '() "/" "Sent Messages"'], searches: ['', '12'] });
    await other.send();
    expect(other.appends()).toEqual([]);
    expect(other.imap.lines.filter((line) => line.includes('EXAMINE'))).toHaveLength(2);
  });

  it('still reports the email as sent when the copy cannot be saved, and logs no personal data', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cases: Array<[ImapScript, string]> = [
      [{ append: 'NO' }, 'MAILBOX_APPEND_REFUSED'],
      [{ append: 'NO_AFTER_LITERAL' }, 'MAILBOX_APPEND_REFUSED'],
      [{ search: 'NO' }, 'MAILBOX_SYNC_FAILED'],
      [{ login: 'NO' }, 'MAILBOX_AUTH_FAILED'],
      [{ folders: ['() "/" INBOX'] }, 'MAILBOX_SENT_FOLDER_MISSING'],
    ];
    for (const [script, code] of cases) {
      warn.mockClear();
      const { send, smtp } = setup(script);
      expect((await send()).providerMessageId).toBe('m1@example.com');
      expect(smtp.lines.filter((line) => line === 'DATA')).toHaveLength(1);
      expect(warn.mock.calls).toEqual([[`[mail-send] no copy saved in the IMAP Sent folder: ${code}`]]);
    }
  });

  it('saves no copy when SMTP did not accept the email, or when it has no Message-ID', async () => {
    const refused = setup({}, '554 rejected');
    await expect(refused.send()).rejects.toMatchObject({ code: 'MAILBOX_SEND_FAILED' });
    expect(refused.hosts).toEqual(['smtp.example.com']);

    const noId = setup();
    const sent = await noId.send({ rawRfc822: 'Subject: Hi\r\n\r\nBody' });
    expect(sent.providerThreadId).toBeNull();
    expect(noId.hosts).toEqual(['smtp.example.com']);
  });

  it('gives a synced sent email the conversation id its send returned, and leaves other folders alone', async () => {
    const syncOne = async (isSentFolder: boolean) => {
      const { socket } = fakeSocket('* OK ready\r\n', (line, emit) => {
        const [tag = '', cmd = '', ...rest] = line.split(' ');
        if (cmd === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
        else if (cmd === 'LOGIN') emit(`${tag} OK done\r\n`);
        else if (cmd === 'EXAMINE') emit(`* 1 EXISTS\r\n* OK [UIDVALIDITY 9]\r\n* OK [UIDNEXT 4]\r\n${tag} OK done\r\n`);
        else if (rest[0] === 'SEARCH') emit(`* SEARCH 3\r\n${tag} OK done\r\n`);
        else if (line.includes('RFC822.SIZE')) emit(`* 1 FETCH (UID 3 RFC822.SIZE ${Buffer.byteLength(RAW)})\r\n${tag} OK done\r\n`);
        else if (rest[0] === 'FETCH') {
          emit(`* 1 FETCH (UID 3 FLAGS (\\Seen) BODY[] {${Buffer.byteLength(RAW)}}\r\n${RAW})\r\n${tag} OK done\r\n`);
        }
      });
      const connector = new LudyMailImapSmtpConnector({ timeoutMs: 1000, connectFn: (async () => socket) as never });
      const prior = { uidvalidity: null, uidnext: null, highestmodseq: null, knownUids: [] };
      const result = await connector.syncFolder(CONFIG, SECRET, 'Sent', prior, { isSentFolder });
      return result.upserts.map((message) => [message.providerMessageId, message.providerThreadId]);
    };
    expect(await syncOne(true)).toEqual([['imap:Sent:9:3', 'imap-msg:m1@example.com']]);
    expect(await syncOne(false)).toEqual([['imap:Sent:9:3', 'imap:Sent:9:3']]);
  });
});
