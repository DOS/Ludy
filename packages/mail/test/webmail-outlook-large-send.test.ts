// SPDX-License-Identifier: AGPL-3.0-only
// Outlook emails too large for one Microsoft Graph request (#13982): draft, files, then send.
import { EgressError } from '@ludy/kernel-runtime';
import { describe, expect, it } from 'vitest';
import {
  LudyMailOutlookConnector,
  buildOutboundRfc822,
  detachOutboundFiles,
  type OutboundRfc822Attachment,
} from '../src/index.ts';

const MB = 1024 * 1024;
const UPLOAD_URL = 'https://outlook.office.com/api/gv1.0/users(1)/messages(2)/AttachmentSessions(3)?authtoken=secret-upload';

const file = (filename: string, size: number, fill = 7): OutboundRfc822Attachment => ({
  filename,
  contentType: 'application/pdf',
  content: Buffer.alloc(size, fill),
});

const build = (attachments: OutboundRfc822Attachment[], bodyHtml?: string) =>
  buildOutboundRfc822({
    from: { email: 'sales@example.com', name: 'Bán hàng' },
    to: [{ email: 'client@example.com' }],
    bcc: [{ email: 'boss@example.com' }],
    subject: 'Báo giá',
    bodyText: 'Gửi anh báo giá.',
    bodyHtml,
    rfcMessageId: '<large-1@example.com>',
    inReplyTo: '<question@example.com>',
    references: ['<question@example.com>'],
    attachments,
    includeBccHeader: true,
  }).rawRfc822;

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Buffer;
}

type ForcedAnswer = number | { status: number; data?: unknown };

const parseContentRange = (header: string | undefined): { start: number; end: number; total: number } | null => {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(header ?? '');
  if (!match) return null;
  return { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) };
};

/** A fake Graph; `answer` can take over a request by returning a status (or status and JSON body), or throw to drop the connection. */
function fakeGraph(answer: (call: Call) => ForcedAnswer | undefined = () => undefined, uploadUrl = UPLOAD_URL) {
  const calls: Call[] = [];
  const requestFn = (async (
    url: string,
    req: { method: string; headers?: Record<string, string>; body?: Buffer },
    options: { hostAllowed?: (host: string) => boolean; maxBytes: number },
  ) => {
    expect(options.hostAllowed?.(new URL(url).hostname)).toBe(true);
    const call = { method: req.method, url, headers: req.headers ?? {}, body: Buffer.from(req.body ?? '') };
    calls.push(call);
    const forced = answer(call);
    const json = (status: number, data?: unknown) => {
      const body = Buffer.from(data === undefined ? '' : JSON.stringify(data), 'utf8');
      if (body.byteLength > options.maxBytes) throw new EgressError('too_large', 'the response is too large');
      return { status, headers: {}, body };
    };
    if (forced !== undefined) return typeof forced === 'number' ? json(forced) : json(forced.status, forced.data);
    if (url.endsWith('/createUploadSession')) return json(201, { uploadUrl });
    if (url.endsWith('/me/messages')) return json(201, { id: 'draft/1=', body: { content: call.body.toString() } });
    // Graph answers with the attachment it stored, content included.
    if (url.endsWith('/attachments')) return json(201, JSON.parse(call.body.toString()));
    if (url.endsWith('/send') || url.endsWith('/sendMail')) return json(202);
    if (req.method === 'DELETE') return json(204);
    if (req.method === 'PUT') {
      const range = parseContentRange(call.headers['content-range']);
      if (range && range.end + 1 < range.total) return json(200, { nextExpectedRanges: [`${range.end + 1}-`] });
      return json(201, {});
    }
    return json(201, {});
  }) as never;
  const connector = new LudyMailOutlookConnector({ clientId: 'oid', clientSecret: 'osec', requestFn });
  const send = (rawRfc822: string) => connector.sendMime({ accessToken: 'graph-token', rawRfc822 });
  const steps = () => calls.map((c) => `${c.method} ${c.url.replace('https://graph.microsoft.com/v1.0', '').split('?')[0]}`);
  return { calls, send, steps };
}

const DRAFT = '/me/messages/draft%2F1%3D';

describe('detachOutboundFiles (#13982)', () => {
  it('gives back every file as it was attached, and the message without them', () => {
    const attachments = [
      { ...file('Hợp đồng nguyên tắc số 12/2026 (bản đã ký) - Công ty Đại Phát.pdf', 1000, 1) },
      { ...file('a; filename*=x.pdf', 57, 2) },
      { ...file('Báo giá.pdf', 0), contentType: 'application/octet-stream' },
      { ...file('scan.png', 80, 3), contentType: 'image/png', isInline: true, contentId: 'pic@1' },
    ];
    const raw = build(attachments);
    const detached = detachOutboundFiles(raw)!;
    expect(detached.files).toEqual(
      attachments.map((a) => ({
        filename: a.filename,
        contentType: a.contentType,
        content: a.content,
        isInline: 'isInline' in a,
        contentId: 'contentId' in a ? a.contentId : null,
      })),
    );
    const headerBlock = (value: string) => value.slice(0, value.indexOf('\r\n\r\n')).split(/\r\nContent-Type:/)[0]!.replace(/^Date: .*\r\n/, '');
    const plain = build([]);
    expect(headerBlock(detached.rawRfc822)).toBe(headerBlock(plain));
    expect(detached.rawRfc822.slice(detached.rawRfc822.indexOf('\r\nContent-Type:'))).toBe(plain.slice(plain.indexOf('\r\nContent-Type:')));
  });

  it('keeps pictures shown inside the email in the message', () => {
    const raw = build([{ ...file('logo.png', 40), isInline: true, contentId: 'logo@1' }, file('a.pdf', 40)], '<img src="cid:logo@1">');
    const detached = detachOutboundFiles(raw)!;
    expect(detached.files.map((f) => f.filename)).toEqual(['a.pdf']);
    expect(detached.rawRfc822).toContain('Content-ID: <logo@1>');
    expect(detached.rawRfc822).not.toContain('ludy-mix-');
  });

  it('leaves a message without files, or of another shape, alone', () => {
    expect(detachOutboundFiles(build([]))).toBeNull();
    expect(detachOutboundFiles('Subject: Hi\r\n\r\nBody')).toBeNull();
  });
});

describe('Outlook send of large emails (#13982)', () => {
  it('sends a small email in one request, as before', async () => {
    const graph = fakeGraph();
    const raw = build([file('a.pdf', 100_000)]);
    await graph.send(raw);
    expect(graph.steps()).toEqual(['POST /me/sendMail']);
    expect(Buffer.from(graph.calls[0]!.body.toString(), 'base64').toString('utf8')).toBe(raw);
  });

  it('saves a draft, adds each file and sends it, without the token on the upload host', async () => {
    const graph = fakeGraph();
    const big = file('Bản vẽ.pdf', 9 * MB);
    for (let i = 0; i < big.content.byteLength; i += 1) big.content[i] = i % 251;
    await graph.send(build([file('nhỏ.pdf', 2.5 * MB), big]));

    expect(graph.steps()).toEqual([
      'POST /me/messages',
      `POST ${DRAFT}/attachments`,
      `POST ${DRAFT}/attachments/createUploadSession`,
      ...Array(3).fill(`PUT ${UPLOAD_URL.split('?')[0]}`),
      `POST ${DRAFT}/send`,
    ]);
    for (const call of graph.calls) expect(call.body.byteLength).toBeLessThan(4_000_000);

    const draft = Buffer.from(graph.calls[0]!.body.toString(), 'base64').toString('utf8');
    expect(draft).toContain('Message-ID: <large-1@example.com>');
    expect(draft).toContain('In-Reply-To: <question@example.com>');
    expect(draft).toContain('Bcc: boss@example.com');
    expect(draft).not.toContain('Content-Disposition');

    const small = JSON.parse(graph.calls[1]!.body.toString()) as Record<string, string>;
    expect(small).toMatchObject({ '@odata.type': '#microsoft.graph.fileAttachment', name: 'nhỏ.pdf', contentType: 'application/pdf' });
    expect(Buffer.from(small.contentBytes!, 'base64').byteLength).toBe(2.5 * MB);
    expect(JSON.parse(graph.calls[2]!.body.toString())).toEqual({
      AttachmentItem: { attachmentType: 'file', name: 'Bản vẽ.pdf', size: 9 * MB, contentType: 'application/pdf', isInline: false },
    });

    const puts = graph.calls.filter((c) => c.method === 'PUT');
    expect(Buffer.concat(puts.map((c) => c.body)).equals(Buffer.from(big.content))).toBe(true);
    let start = 0;
    for (const put of puts) {
      expect(put.url).toBe(UPLOAD_URL);
      expect(Object.keys(put.headers).map((h) => h.toLowerCase())).not.toContain('authorization');
      expect(put.headers['content-range']).toBe(`bytes ${start}-${start + put.body.byteLength - 1}/${9 * MB}`);
      start += put.body.byteLength;
    }
    for (const call of graph.calls.filter((c) => c.method === 'POST')) expect(call.headers.authorization).toBe('Bearer graph-token');
  });

  it.each([
    ['a refused upload', 503],
    ['a dropped connection', 'drop'],
  ] as const)('records %s as failed and removes the draft', async (_name, how) => {
    const graph = fakeGraph((call) => {
      if (call.method !== 'PUT') return undefined;
      if (how === 'drop') throw new EgressError('network', 'the connection failed');
      return how;
    });
    const error = await graph.send(build([file('a.pdf', 5 * MB)])).then(() => null, (e: unknown) => e as Error);
    expect(error).toMatchObject({ code: 'MAILBOX_SEND_FAILED', details: { definite: true } });
    expect(error!.message).not.toContain('authtoken');
    expect(graph.steps().at(-1)).toBe(`DELETE ${DRAFT}`);
    expect(graph.steps()).not.toContain(`POST ${DRAFT}/send`);
  });

  it('fails and removes the draft when the final upload chunk returns 200 with pending nextExpectedRanges (#13998)', async () => {
    const graph = fakeGraph((call) => {
      if (call.method !== 'PUT') return undefined;
      const range = parseContentRange(call.headers['content-range']);
      if (range && range.end + 1 === range.total) {
        return { status: 200, data: { nextExpectedRanges: ['4194304-'] } };
      }
      return undefined;
    });
    const error = await graph.send(build([file('a.pdf', 5 * MB)])).then(() => null, (e: unknown) => e as Error);
    expect(error).toMatchObject({ code: 'MAILBOX_SEND_FAILED', details: { definite: true, httpStatus: 200 } });
    expect(error!.message).toContain('incomplete upload (HTTP 200)');
    expect(error!.message).not.toContain('authtoken');
    expect(graph.steps().at(-1)).toBe(`DELETE ${DRAFT}`);
    expect(graph.steps()).not.toContain(`POST ${DRAFT}/send`);
  });

  it('fails and removes the draft when the final upload chunk returns 200 with an empty body (#13998)', async () => {
    const graph = fakeGraph((call) => {
      if (call.method !== 'PUT') return undefined;
      const range = parseContentRange(call.headers['content-range']);
      if (range && range.end + 1 === range.total) return { status: 200, data: {} };
      return undefined;
    });
    const error = await graph.send(build([file('a.pdf', 5 * MB)])).then(() => null, (e: unknown) => e as Error);
    expect(error).toMatchObject({ code: 'MAILBOX_SEND_FAILED', details: { definite: true, httpStatus: 200 } });
    expect(error!.message).toContain('incomplete upload (HTTP 200)');
    expect(error!.message).not.toContain('authtoken');
    expect(graph.steps().at(-1)).toBe(`DELETE ${DRAFT}`);
    expect(graph.steps()).not.toContain(`POST ${DRAFT}/send`);
  });

  it('fails and removes the draft when a non-final upload chunk returns 201 prematurely (#13998)', async () => {
    const graph = fakeGraph((call) => {
      if (call.method !== 'PUT') return undefined;
      const range = parseContentRange(call.headers['content-range']);
      if (range && range.end + 1 < range.total) return 201;
      return undefined;
    });
    const error = await graph.send(build([file('a.pdf', 5 * MB)])).then(() => null, (e: unknown) => e as Error);
    expect(error).toMatchObject({ code: 'MAILBOX_SEND_FAILED', details: { definite: true, httpStatus: 201 } });
    expect(error!.message).not.toContain('authtoken');
    expect(graph.calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
    expect(graph.steps().at(-1)).toBe(`DELETE ${DRAFT}`);
    expect(graph.steps()).not.toContain(`POST ${DRAFT}/send`);
  });

  it('sends no file to a host that is not the upload host of Microsoft', async () => {
    for (const url of ['https://outlook.office.com.evil.example/u', 'http://outlook.office.com/u', 'https://u:p@outlook.office.com/u', '']) {
      const graph = fakeGraph(undefined, url);
      await expect(graph.send(build([file('a.pdf', 5 * MB)]))).rejects.toMatchObject({ details: { definite: true } });
      expect(graph.calls.filter((c) => c.method === 'PUT')).toEqual([]);
    }
  });

  it('keeps the draft and the unclear outcome when the last step gives no clear answer', async () => {
    const down = fakeGraph((call) => (call.url.endsWith('/send') ? 503 : undefined));
    await expect(down.send(build([file('a.pdf', 5 * MB)]))).rejects.toMatchObject({ details: { definite: false, httpStatus: 503 } });
    expect(down.steps().at(-1)).toBe(`POST ${DRAFT}/send`);

    const dropped = fakeGraph((call) => {
      if (call.url.endsWith('/send')) throw new EgressError('timeout', 'took too long');
      return undefined;
    });
    await expect(dropped.send(build([file('a.pdf', 5 * MB)]))).rejects.toBeInstanceOf(EgressError);
    expect(dropped.steps().at(-1)).toBe(`POST ${DRAFT}/send`);
  });

  it('removes the draft when Microsoft refuses the last step, and reports an expired sign-in as such', async () => {
    const refused = fakeGraph((call) => (call.url.endsWith('/send') ? 403 : undefined));
    await expect(refused.send(build([file('a.pdf', 5 * MB)]))).rejects.toMatchObject({ details: { definite: true, httpStatus: 403 } });
    expect(refused.steps().at(-1)).toBe(`DELETE ${DRAFT}`);

    const expired = fakeGraph((call) => (call.url.endsWith('/me/messages') ? 401 : undefined));
    await expect(expired.send(build([file('a.pdf', 5 * MB)]))).rejects.toMatchObject({ code: 'OAUTH_EXPIRED' });
    expect(expired.steps()).toEqual(['POST /me/messages']);
  });
});
