// SPDX-License-Identifier: AGPL-3.0-only
// What a customer's mail carries besides its text (issues #2758, #9833, plan docs/plan/conversations.md section 6.7 "Attachments").
// The sandboxed crove-extract parser hands the worker each attachment's bytes (base64) and file name; nothing is fetched from a URL
// in the mail. Supported images, voice notes/audio, videos, and PDF/OOXML office files are kept only when their own magic bytes
// match (never trusting the name or MIME header, and never storing HTML, SVG, XML, scripts, or plain ZIPs), within per-kind size
// caps and at most CONVERSATION_ATTACHMENTS_MAX per mail. Any unsupported or over-cap file shows as a line of name, size and type
// in the message text with no bytes; a file that fails any rule only loses its own bytes and the mail's text always arrives.
//
// The file names are the sender's text: control and bidirectional characters are removed and the length cut. Nothing here logs or returns a name
// or a byte except in the note lines (the message body) and the planned attachments (handed to the store).
import {
  CONVERSATION_ATTACHMENTS_MAX,
  conversationAttachmentMaxBytes,
  type ConversationAttachmentKind,
  type ConversationAttachmentType,
} from '@ludy/kernel-contract';
import { sha256Hex } from '@ludy/kernel-runtime';
import { inspectConversationAttachment } from './conversation-media.ts';

// The attachments looked at in one mail: the parser's own cap, so a hostile mail cannot make a long list.
const MAIL_FILES_LOOKED_AT = 20;
// The longest note listing the files a mail carried, so the list never crowds out the text.
export const MAIL_FILE_NOTE_MAX = 1500;
const NAME_MAX = 80;
// The most pixels a mail's image may have: the stored bytes are served as they came (no re-encoding), so a small file that unpacks into a huge picture
// would cost whoever opens the thread. A header that gives no size is let through (the browser decodes it, as for a platform's image).
export const MAIL_IMAGE_MAX_PIXELS = 40_000_000;
// A real image of a format the store does not take: said so, not called invalid.
const UNSUPPORTED_IMAGE_EXTENSIONS = new Set(['heic', 'heif', 'bmp', 'tif', 'tiff']);
const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'bmp', 'tif', 'tiff', 'heif', 'svg']);

export interface MailImage {
  bytes: Buffer;
  mediaKind: ConversationAttachmentKind;
  contentType: ConversationAttachmentType;
  fileName: string | null;
  width: number | null;
  height: number | null;
  sha256: string;
}

export interface MailFiles {
  // The attachments to store, in the mail's order (images, audio, video, and supported PDF/Office documents).
  images: MailImage[];
  // The lines of the note that lists what was not stored (empty when there is nothing to list).
  lines: string[];
}

// A file name as a short single line: the last path segment, no control, bidirectional or zero-width characters.
export function cleanFileName(name: string | null): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  // oxlint-disable-next-line no-control-regex
  const plain = base.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, ' ').replace(/\s+/g, ' ').trim();
  return plain === '' ? 'tệp không tên' : plain.slice(0, NAME_MAX);
}

function sizeLabel(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(Math.round((bytes / (1024 * 1024)) * 10) / 10).toString().replace('.', ',')} MB`;
}

function kindLabel(kind: ConversationAttachmentKind): string {
  switch (kind) {
    case 'image':
      return 'ảnh';
    case 'audio':
      return 'âm thanh';
    case 'video':
      return 'video';
    case 'file':
      return 'tệp';
  }
}

// The type shown for a file that is not stored: PDF by its own bytes, else the name's extension as the sender wrote it (a label only,
// never a decision). A name that claims an image whose bytes are not one says so.
function typeLabel(name: string, bytes: Buffer): string {
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return 'PDF';
  const extension = /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toLowerCase();
  if (!extension) return 'tệp';
  return IMAGE_EXTENSIONS.has(extension) ? (UNSUPPORTED_IMAGE_EXTENSIONS.has(extension) ? 'ảnh định dạng chưa hỗ trợ' : 'không phải ảnh hợp lệ') : extension.toUpperCase();
}

// storeImages false: the org's day of mailed attachments is spent, so every attachment is listed and none is stored.
export function readMailFiles(attachments: ReadonlyArray<{ filename: string | null; content: string }>, storeImages = true): MailFiles {
  const images: MailImage[] = [];
  const lines: string[] = [];
  for (const attachment of attachments.slice(0, MAIL_FILES_LOOKED_AT)) {
    const bytes = Buffer.from(attachment.content, 'base64');
    if (bytes.byteLength === 0) continue;
    const name = cleanFileName(attachment.filename);
    const inspected = inspectConversationAttachment(bytes);
    if (!inspected) {
      lines.push(`- ${name} (${typeLabel(name, bytes)}, ${sizeLabel(bytes.byteLength)})`);
      continue;
    }
    const maxBytes = conversationAttachmentMaxBytes(inspected.mediaKind);
    const label = kindLabel(inspected.mediaKind);
    if (bytes.byteLength > maxBytes) {
      lines.push(`- ${name} (${label} ${sizeLabel(bytes.byteLength)}, quá lớn nên không lưu)`);
    } else if (inspected.mediaKind === 'image' && inspected.width !== null && inspected.height !== null && inspected.width * inspected.height > MAIL_IMAGE_MAX_PIXELS) {
      lines.push(`- ${name} (ảnh ${inspected.width}x${inspected.height}, độ phân giải quá lớn nên không lưu)`);
    } else if (!storeImages) {
      lines.push(`- ${name} (${label} ${sizeLabel(bytes.byteLength)}, hôm nay Hộp thư đã nhận nhiều ${label === 'ảnh' ? 'ảnh' : 'tệp'} nên không lưu)`);
    } else if (images.length >= CONVERSATION_ATTACHMENTS_MAX) {
      lines.push(`- ${name} (${label} ${sizeLabel(bytes.byteLength)}, thư có quá nhiều ${label === 'ảnh' ? 'ảnh' : 'tệp'} nên không lưu)`);
    } else {
      images.push({
        bytes,
        mediaKind: inspected.mediaKind,
        contentType: inspected.contentType,
        fileName: name === 'tệp không tên' ? null : name,
        width: inspected.width,
        height: inspected.height,
        sha256: sha256Hex(bytes),
      });
    }
  }
  return { images, lines };
}

// The note that lists the files kept out of the thread as bytes, or '' when there is none. Cut at MAIL_FILE_NOTE_MAX with a closing line.
export function mailFilesNote(lines: readonly string[]): string {
  if (lines.length === 0) return '';
  let note = 'Tệp đính kèm (chỉ hiện tên, không lưu nội dung):';
  for (const [i, line] of lines.entries()) {
    if (note.length + line.length + 1 > MAIL_FILE_NOTE_MAX) return `${note}\n- và ${lines.length - i} tệp khác`;
    note += `\n${line}`;
  }
  return note;
}
