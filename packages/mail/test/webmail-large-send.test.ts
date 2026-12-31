// SPDX-License-Identifier: AGPL-3.0-only
// Emails with large files over Gmail and SMTP (#14033). Outlook has its own path (#13982).
import { EventEmitter } from 'node:events';
import type tls from 'node:tls';
import { describe, expect, it, vi } from 'vitest';
import { LudyMailGmailConnector, LudyMailImapSmtpConnector } from '../src/index.ts';

const MB = 1024 * 1024;
const rawOf = (size: number) => `Subject: Bao gia\r\nMessage-ID: <m1@example.com>\r\n\r\n${'QUJD'.repeat(size / 4)}`;

interface Call {
  url: string;
  contentType: string;
  body: Buffer;
  timeoutMs: number;
}

function gmail(status = 200) {
  const calls: Call[] = [];
  const connector = new LudyMailGmailConnector({
    clientId: 'gid',
    clientSecret: 'gsec',
    requestFn: (async (
      url: string,
      req: { headers: Record<string, string>; body: Buffer },
      options: { timeoutMs: number; hostAllowed: (host: string) => boolean },
    ) => {
      expect(options.hostAllowed(new URL(url).hostname)).toBe(true);
      calls.push({ url, contentType: req.headers['content-type'] ?? '', body: req.body, timeoutMs: options.timeoutMs });
      return { status, headers: {}, body: Buffer.from(JSON.stringify({ id: 'g1', threadId: 't1' }), 'utf8') };
    }) as never,
  });
  return { connector, calls };
}

describe('Gmail (#14033)', () => {
  it('uploads a large email unchanged after its conversation id, with time to do so', async () => {
    const { connector, calls } = gmail();
    const raw = rawOf(4 * MB);
    await expect(connector.sendRaw({ accessToken: 'tok', rawRfc822: raw, providerThreadId: 't1' })).resolves.toEqual({
      providerMessageId: 'g1',
      providerThreadId: 't1',
    });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe('https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart');
    expect(call.timeoutMs).toBe(120_000);
    const boundary = /^multipart\/related; boundary=(\S+)$/.exec(call.contentType)?.[1];
    expect(boundary).toBeTruthy();
    const expected =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{"threadId":"t1"}\r\n` +
      `--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n${raw}\r\n--${boundary}--\r\n`;
    expect(call.body.equals(Buffer.from(expected, 'utf8'))).toBe(true);
  });

  it('keeps the JSON address for a small email', async () => {
    const { connector, calls } = gmail();
    const raw = rawOf(1024);
    await connector.sendRaw({ accessToken: 'tok', rawRfc822: raw });
    expect(calls[0]?.url).toBe('https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
    expect(JSON.parse(calls[0]!.body.toString('utf8'))).toEqual({ raw: Buffer.from(raw, 'utf8').toString('base64url') });
  });

  it('reports a refused large email as not sent, and a lost answer as uncertain', async () => {
    for (const [status, definite] of [[413, true], [503, false]] as const) {
      await expect(gmail(status).connector.sendRaw({ accessToken: 'tok', rawRfc822: rawOf(4 * MB) })).rejects.toMatchObject({
        code: 'MAILBOX_SEND_FAILED',
        details: { definite, httpStatus: status },
      });
    }
  });
});

describe('SMTP (#14033)', () => {
  const send = (finalAnswer: string) => {
    const ee = new EventEmitter();
    const answer = (line: string) => queueMicrotask(() => ee.emit('data', Buffer.from(`${line}\r\n`, 'utf8')));
    const socket = Object.assign(ee, {
      write(chunk: string): boolean {
        if (chunk.startsWith('EHLO')) answer('250 ok');
        else if (chunk.startsWith('AUTH')) answer('235 ok');
        else if (chunk === 'DATA\r\n') answer('354 go');
        else if (chunk.endsWith('\r\n.\r\n')) answer(finalAnswer);
        else if (/^(MAIL FROM|RCPT TO)/.test(chunk)) answer('250 ok');
        return true;
      },
      destroy(): void {
        ee.emit('close');
      },
    }) as unknown as tls.TLSSocket;
    return new LudyMailImapSmtpConnector({ timeoutMs: 1000, connectFn: (async () => socket) as never }).sendRaw(
      { imapHost: 'imap.example.com', imapPort: 993, smtpHost: 'smtp.example.com', smtpPort: 587 },
      { kind: 'imap_smtp', username: 'u@example.com', password: 'secret-pw' },
      { fromAddress: 'u@example.com', recipients: ['khach@example.com'], rawRfc822: rawOf(1024) },
    );
  };

  it('reports an email over the size limit of the server as not sent; other late refusals stay uncertain', async () => {
    await expect(send('552 message too large')).rejects.toMatchObject({ details: { definite: true, smtpCode: 552 } });
    await expect(send('554 refused')).rejects.toMatchObject({ details: { definite: false, smtpCode: 554 } });
    await expect(send('250 queued')).resolves.toMatchObject({ providerMessageId: 'm1@example.com' });
  });

  it('scales sendRaw overallDeadline with payload size for slow 25 MB uploads (#14073)', async () => {
    const captureDataTimeout = async (sizeBytes: number, slowRcptSteps: number) => {
      let now = 1_000_000;
      let inDataBody = false;
      let capturedMs: number | null = null;
      let finishTimer!: () => void;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const realSetTimeout = globalThis.setTimeout;
      const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
        if (inDataBody && capturedMs === null) {
          capturedMs = ms ?? 0;
          finishTimer = fn;
          return 0 as unknown as ReturnType<typeof setTimeout>;
        }
        return realSetTimeout(fn, ms);
      }) as typeof setTimeout);

      try {
        const ee = new EventEmitter();
        const answer = (line: string) => queueMicrotask(() => ee.emit('data', Buffer.from(`${line}\r\n`, 'utf8')));
        const socket = Object.assign(ee, {
          write(chunk: string): boolean {
            if (chunk.startsWith('EHLO')) answer('250 ok');
            else if (chunk.startsWith('AUTH')) answer('235 ok');
            else if (chunk.startsWith('MAIL FROM')) answer('250 ok');
            else if (chunk.startsWith('RCPT TO')) {
              if (slowRcptSteps > 0) now += 10_000;
              answer('250 ok');
            } else if (chunk === 'DATA\r\n') answer('354 go');
            else if (chunk.endsWith('\r\n.\r\n')) {
              inDataBody = true;
              queueMicrotask(() => finishTimer?.());
            }
            return true;
          },
          destroy(): void {
            ee.emit('close');
          },
        }) as unknown as tls.TLSSocket;

        const recipients =
          slowRcptSteps > 0
            ? Array.from({ length: slowRcptSteps }, (_, i) => `r${i}@example.com`)
            : ['khach@example.com'];
        await expect(
          new LudyMailImapSmtpConnector({ connectFn: (async () => socket) as never }).sendRaw(
            { imapHost: 'imap.example.com', imapPort: 993, smtpHost: 'smtp.example.com', smtpPort: 587 },
            { kind: 'imap_smtp', username: 'u@example.com', password: 'secret-pw' },
            { fromAddress: 'u@example.com', recipients, rawRfc822: rawOf(sizeBytes) },
          ),
        ).rejects.toMatchObject({ code: 'timeout' });
        return capturedMs;
      } finally {
        timeoutSpy.mockRestore();
        nowSpy.mockRestore();
      }
    };

    // After 10 x 10 s RCPT TO delays, a 1 KB message has 20 s left under the 120 s default ceiling.
    expect(await captureDataTimeout(1024, 10)).toBe(20_000);
    // A 25 MB payload + 50 B headers (26,214,450 B) needs ceil(26,214,450 / 409,600) s = 65 s,
    // extending overallDeadline by 65 s - 30 s = 35 s to 155 s (55 s remaining after 100 s).
    expect(await captureDataTimeout(25 * MB, 10)).toBe(55_000);
    // With zero pre-DATA delay, the 25 MB upload gets its full 65 s budget (above messageTimeoutMs = 30 s).
    expect(await captureDataTimeout(25 * MB, 0)).toBe(65_000);
  });
});
