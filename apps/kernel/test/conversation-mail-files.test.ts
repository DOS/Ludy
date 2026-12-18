// SPDX-License-Identifier: AGPL-3.0-only
// What a customer's mail carries besides its text (#2758, #9833): supported images, audio, video, and PDF/OOXML
// documents are detected by magic bytes alone (never by filename or MIME header), held to per-kind size caps and a
// count, and unsupported or over-cap files stay as a note line with no bytes. No database needed.
import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_ATTACHMENTS_MAX,
  CONVERSATION_AUDIO_MAX_BYTES,
  CONVERSATION_IMAGE_MAX_BYTES,
} from '@ludy/kernel-contract';
import type { ExtractedEmail } from '@ludy/extract-contract';
import { cleanFileName, mailFilesNote, readMailFiles } from '../src/conversation-mail-files.ts';

import { conversationEventOf } from '../src/inbound.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const PDF = Buffer.from('%PDF-1.4\n%%EOF\n', 'latin1');
const OGG = Buffer.from('OggS\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00', 'latin1');
const MP4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML = Buffer.from('<html><body><script>alert(1)</script></body></html>');
// A PNG whose header says 10000 x 10000 pixels (100 MP) in a few bytes: a small file that unpacks into a huge picture.
const BOMB = Buffer.from(PNG);
BOMB.writeUInt32BE(10_000, 16);
BOMB.writeUInt32BE(10_000, 20);
const file = (filename: string | null, bytes: Buffer) => ({ filename, content: bytes.toString('base64') });

describe('readMailFiles', () => {
  it('keeps supported images, PDFs, voice notes and videos in order with their cleaned file names', () => {
    const got = readMailFiles([
      file('a.png', PNG),
      file('b.jpg', JPEG),
      file('hoa-don.pdf', PDF),
      file('ghi-am.ogg', OGG),
      file('clip.mp4', MP4),
    ]);
    expect(got.images.map((i) => [i.mediaKind, i.contentType, i.fileName])).toEqual([
      ['image', 'image/png', 'a.png'],
      ['image', 'image/jpeg', 'b.jpg'],
      ['file', 'application/pdf', 'hoa-don.pdf'],
      ['audio', 'audio/ogg', 'ghi-am.ogg'],
      ['video', 'video/mp4', 'clip.mp4'],
    ]);
    expect(got.images[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(got.lines).toEqual([]);
  });

  it('decides by the bytes: PDF bytes named .png are classified as file/pdf, and SVG/HTML/plain text are never stored', () => {
    const got = readMailFiles([
      file('gia-mao.png', PDF),
      file('logo.svg', SVG),
      file('page.html', HTML),
      file('text.jpg', Buffer.from('not an image')),
    ]);
    expect(got.images.map((i) => [i.mediaKind, i.contentType, i.fileName])).toEqual([
      ['file', 'application/pdf', 'gia-mao.png'],
    ]);
    expect(got.lines).toEqual([
      '- logo.svg (không phải ảnh hợp lệ, 1 KB)',
      '- page.html (HTML, 1 KB)',
      '- text.jpg (không phải ảnh hợp lệ, 1 KB)',
    ]);
  });

  it('skips attachments over their per-kind size cap and past the count cap, with a note, and never drops the others', () => {
    const hugeImage = Buffer.concat([PNG, Buffer.alloc(CONVERSATION_IMAGE_MAX_BYTES)]);
    const hugeAudio = Buffer.concat([OGG, Buffer.alloc(CONVERSATION_AUDIO_MAX_BYTES)]);
    const many = Array.from({ length: CONVERSATION_ATTACHMENTS_MAX + 2 }, (_, i) => file(`m${i}.png`, PNG));
    const got = readMailFiles([file('lon.png', hugeImage), file('dai.ogg', hugeAudio), ...many]);
    expect(got.images).toHaveLength(CONVERSATION_ATTACHMENTS_MAX);
    expect(got.lines[0]).toMatch(/^- lon\.png \(ảnh 5(,0)? MB, quá lớn nên không lưu\)$/);
    expect(got.lines[1]).toMatch(/^- dai\.ogg \(âm thanh 10(,0)? MB, quá lớn nên không lưu\)$/);
    expect(got.lines.slice(2)).toHaveLength(2);
    expect(got.lines[2]).toContain('quá nhiều ảnh');
  });

  it('lists an image whose header says it has too many pixels, and every attachment once the org’s day of mailed attachments is spent', () => {
    const got = readMailFiles([file('bom.png', BOMB), file('a.png', PNG)]);
    expect(got.images.map((i) => i.width)).toEqual([1]);
    expect(got.lines).toEqual(['- bom.png (ảnh 10000x10000, độ phân giải quá lớn nên không lưu)']);
    const spent = readMailFiles([file('a.png', PNG), file('b.jpg', JPEG)], false);
    expect(spent.images).toEqual([]);
    expect(spent.lines).toHaveLength(2);
    expect(spent.lines[0]).toContain('hôm nay Hộp thư đã nhận nhiều ảnh nên không lưu');
  });

  it('strips the line and paragraph separators, word joiners and Arabic letter mark from a file name', () => {
    const unsafe = [0x2028, 0x2029, 0x2060, 0x2064, 0x061c, 0x180e].map((c) => String.fromCharCode(c)).join('');
    expect(cleanFileName(`a${unsafe}b.pdf`)).toBe('a b.pdf');
  });

  it('cleans the sender’s file name to one short line', () => {
    expect(cleanFileName('C:\\Users\\x\\..\\hóa đơn\u202Egnp.exe\n.pdf')).toBe('hóa đơn gnp.exe .pdf');
    expect(cleanFileName(null)).toBe('tệp không tên');
    expect(cleanFileName('a'.repeat(300))).toHaveLength(80);
  });

  it('lists a long run of files within the note’s cap', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `- ${'x'.repeat(78)}${i} (PDF, 1 KB)`);
    const note = mailFilesNote(lines);
    expect(note.length).toBeLessThanOrEqual(1600);
    expect(note).toMatch(/và \d+ tệp khác$/);
    expect(mailFilesNote([])).toBe('');
  });
});

describe('conversationEventOf with attachments', () => {
  const base: ExtractedEmail = {
    from: 'khach@mau.test',
    fromName: 'Khách',
    to: ['x@in.test'],
    subject: 'Hỏi',
    messageId: '<m1@mau.test>',
    text: 'Xin chào',
    attachments: [],
  } as unknown as ExtractedEmail;

  it('counts supported attachments in the event, keeps their bytes out of it, and lists unsupported files in the text', () => {
    const made = conversationEventOf(
      { ...base, attachments: [file('a.png', PNG), file('b.pdf', PDF), file('bad.svg', SVG)] },
      'a'.repeat(64),
      'in.test',
      new Date(),
    );
    if (!('event' in made)) throw new Error('expected an event');
    expect(made.event.mailImages).toBe(2);
    expect(made.event.mailImageBytes).toBe(PNG.byteLength + PDF.byteLength);
    expect(made.event.mailAttachments).toEqual([
      { mediaKind: 'image', fileName: 'a.png' },
      { mediaKind: 'file', fileName: 'b.pdf' },
    ]);
    expect(made.images).toHaveLength(2);
    expect(made.event.text).toBe('Xin chào\n\nTệp đính kèm (chỉ hiện tên, không lưu nội dung):\n- bad.svg (không phải ảnh hợp lệ, 1 KB)');
    expect(JSON.stringify(made.event)).not.toContain(PNG.toString('base64'));
    expect(JSON.stringify(made.event)).not.toContain(PDF.toString('base64'));
    expect(made.event.text).not.toContain('a.png');
    expect(made.event.text).not.toContain('b.pdf');
  });

  it('keeps a mail with only attachments readable, and a mail with none unchanged', () => {
    const imagesOnly = conversationEventOf({ ...base, text: '', attachments: [file('a.png', PNG)] }, 'a'.repeat(64), 'in.test', new Date());
    if (!('event' in imagesOnly)) throw new Error('expected an event');
    expect(imagesOnly.event.text).toBe('[Thư không có chữ, chỉ có ảnh đính kèm]');
    const pdfOnly = conversationEventOf({ ...base, text: '', attachments: [file('hd.pdf', PDF)] }, 'a'.repeat(64), 'in.test', new Date());
    if (!('event' in pdfOnly)) throw new Error('expected an event');
    expect(pdfOnly.event.text).toBe('[Thư không có chữ, chỉ có tệp đính kèm]');
    const plain = conversationEventOf(base, 'a'.repeat(64), 'in.test', new Date());
    if (!('event' in plain)) throw new Error('expected an event');
    expect(plain.event.text).toBe('Xin chào');
    expect(plain.event.mailImages).toBeUndefined();
  });
});
