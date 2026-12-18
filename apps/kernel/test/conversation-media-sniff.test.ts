// SPDX-License-Identifier: AGPL-3.0-only
// Magic-byte sniffing, OOXML central-directory checks, signature matching, and per-kind size caps for
// conversation attachments (#9833). Pure unit tests: no database needed.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CONVERSATION_AUDIO_MAX_BYTES,
  CONVERSATION_FILE_MAX_BYTES,
  CONVERSATION_IMAGE_MAX_BYTES,
  CONVERSATION_VIDEO_MAX_BYTES,
  conversationAttachmentMaxBytes,
} from '@ludy/kernel-contract';
import {
  fetchConversationAttachmentUrl,
  inspectConversationAttachment,
  matchesConversationAttachmentSignature,
  sniffConversationAttachment,
} from '../src/conversation-media.ts';

function buildZip(entryNames: readonly string[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  for (const name of entryNames) {
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30 + nameBuf.byteLength);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(nameBuf.byteLength, 26);
    nameBuf.copy(local, 30);
    localParts.push(local);

    const cd = Buffer.alloc(46 + nameBuf.byteLength);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(nameBuf.byteLength, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);

    offset += local.byteLength;
  }
  const cdSize = cdParts.reduce((s, b) => s + b.byteLength, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entryNames.length, 8);
  eocd.writeUInt16LE(entryNames.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...cdParts, eocd]);
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.7\n%%EOF\n', 'latin1');
const OGG = Buffer.from('OggS\x00\x02\x00\x00\x00\x00\x00\x00', 'latin1');
const MP3_ID3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
const WAV = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1');
const AMR = Buffer.from('#!AMR\n\x00\x00', 'latin1');
const M4A = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0x00, 0x00, 0x00, 0x00, 0x69, 0x73, 0x6f, 0x6d]);
const MP4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]);
const MOV = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 0x20, 0x05, 0x03, 0x00, 0x71, 0x74, 0x20, 0x20]);
const THREEGP = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x33, 0x67, 0x70, 0x34, 0x00, 0x00, 0x00, 0x00, 0x33, 0x67, 0x70, 0x34]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]), Buffer.from('webm', 'latin1')]);
const DOCX = buildZip(['[Content_Types].xml', 'word/document.xml']);
const XLSX = buildZip(['[Content_Types].xml', 'xl/workbook.xml']);
const PPTX = buildZip(['[Content_Types].xml', 'ppt/presentation.xml']);
const PLAIN_ZIP = buildZip(['readme.txt', 'payload.js']);
const AMBIGUOUS_OOXML = buildZip(['[Content_Types].xml', 'word/document.xml', 'xl/workbook.xml']);

describe('sniffConversationAttachment & matchesConversationAttachmentSignature (#9833)', () => {
  it('classifies images, PDF, OOXML documents, voice notes, and videos strictly from bytes', () => {
    expect(sniffConversationAttachment(PNG)).toBe('image/png');
    expect(sniffConversationAttachment(PDF)).toBe('application/pdf');
    expect(sniffConversationAttachment(DOCX)).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(sniffConversationAttachment(XLSX)).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(sniffConversationAttachment(PPTX)).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation');
    expect(sniffConversationAttachment(OGG)).toBe('audio/ogg');
    expect(sniffConversationAttachment(MP3_ID3)).toBe('audio/mpeg');
    expect(sniffConversationAttachment(WAV)).toBe('audio/wav');
    expect(sniffConversationAttachment(AMR)).toBe('audio/amr');
    expect(sniffConversationAttachment(M4A)).toBe('audio/mp4');
    expect(sniffConversationAttachment(MP4)).toBe('video/mp4');
    expect(sniffConversationAttachment(MP4, 'audio')).toBe('audio/mp4');
    expect(sniffConversationAttachment(MOV)).toBe('video/quicktime');
    expect(sniffConversationAttachment(THREEGP)).toBe('video/3gpp');
    expect(sniffConversationAttachment(WEBM)).toBe('video/webm');
    expect(sniffConversationAttachment(WEBM, 'audio')).toBe('audio/webm');
  });

  it('refuses HTML, SVG, XML, UTF-16LE BOM HTML/SVG, fake ID3 text, truncated ADTS, plain ZIP archives, and ambiguous OOXML', () => {
    expect(sniffConversationAttachment(Buffer.from('<html><script>alert(1)</script></html>'))).toBeNull();
    expect(sniffConversationAttachment(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'))).toBeNull();
    expect(sniffConversationAttachment(Buffer.from('<?xml version="1.0"?><doc/>'))).toBeNull();
    expect(sniffConversationAttachment(Buffer.from([0xff, 0xfe, 0x3c, 0x00, 0x68, 0x00, 0x74, 0x00, 0x6d, 0x00]))).toBeNull();
    expect(sniffConversationAttachment(Buffer.from('ID3<html><script>alert(1)</script></html>'))).toBeNull();
    expect(sniffConversationAttachment(Buffer.from([0xff, 0xf1, 0x50, 0x80]))).toBeNull();
    expect(sniffConversationAttachment(PLAIN_ZIP)).toBeNull();
    expect(sniffConversationAttachment(AMBIGUOUS_OOXML)).toBeNull();
    expect(sniffConversationAttachment(Buffer.from('ab'))).toBeNull();
    expect(matchesConversationAttachmentSignature(Buffer.from([0xff, 0xfe, 0x3c, 0x00]), 'audio/mpeg')).toBe(false);
    expect(matchesConversationAttachmentSignature(Buffer.from('ID3<html>bad</html>'), 'audio/mpeg')).toBe(false);
  });

  it('verifies head signatures for streamed/Range serving and rejects spoofed HTML', () => {
    expect(matchesConversationAttachmentSignature(PNG, 'image/png')).toBe(true);
    expect(matchesConversationAttachmentSignature(PDF, 'application/pdf')).toBe(true);
    expect(matchesConversationAttachmentSignature(DOCX.subarray(0, 16), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe(true);
    expect(matchesConversationAttachmentSignature(OGG, 'audio/ogg')).toBe(true);
    expect(matchesConversationAttachmentSignature(MP4, 'video/mp4')).toBe(true);
    expect(matchesConversationAttachmentSignature(Buffer.from('<html>bad</html>'), 'application/pdf')).toBe(false);
    expect(matchesConversationAttachmentSignature(PDF, 'image/png')).toBe(false);
  });

  it('enforces per-kind size caps (5/10/15/20 MiB)', () => {
    expect(conversationAttachmentMaxBytes('image')).toBe(CONVERSATION_IMAGE_MAX_BYTES);
    expect(conversationAttachmentMaxBytes('audio')).toBe(CONVERSATION_AUDIO_MAX_BYTES);
    expect(conversationAttachmentMaxBytes('file')).toBe(CONVERSATION_FILE_MAX_BYTES);
    expect(conversationAttachmentMaxBytes('video')).toBe(CONVERSATION_VIDEO_MAX_BYTES);
    expect(inspectConversationAttachment(PDF)).toEqual({ mediaKind: 'file', contentType: 'application/pdf', width: null, height: null });
  });
});

describe('fetchConversationAttachmentUrl (#9833)', () => {
  let server: Server;
  let baseUrl = '';
  const egress = { allowed: () => true, anyPort: true, httpsOnly: false };

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/ok.pdf') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(PDF);
      } else if (req.url === '/html.pdf') {
        res.writeHead(200, { 'content-type': 'application/pdf' }).end('<html><script>alert(1)</script></html>');
      } else if (req.url === '/big.ogg') {
        res.writeHead(200, { 'content-type': 'audio/ogg' }).end(Buffer.concat([OGG, Buffer.alloc(CONVERSATION_AUDIO_MAX_BYTES + 16)]));
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('accepts valid PDF bytes, marks HTML as UNSUPPORTED_TYPE with keepRefusal, and marks oversize audio as TOO_LARGE with keepRefusal', async () => {
    const ok = await fetchConversationAttachmentUrl(`${baseUrl}/ok.pdf`, { hosts: ['127.0.0.1'], egress, mediaKind: 'file' });
    expect(ok).toMatchObject({ kind: 'attachment', mediaKind: 'file', contentType: 'application/pdf' });

    const bad = await fetchConversationAttachmentUrl(`${baseUrl}/html.pdf`, { hosts: ['127.0.0.1'], egress, mediaKind: 'file' });
    expect(bad).toEqual({ kind: 'failed', retry: false, code: 'UNSUPPORTED_TYPE', keepRefusal: true });

    const big = await fetchConversationAttachmentUrl(`${baseUrl}/big.ogg`, { hosts: ['127.0.0.1'], egress, mediaKind: 'audio' });
    expect(big).toEqual({ kind: 'failed', retry: false, code: 'TOO_LARGE', keepRefusal: true });
  });
});
