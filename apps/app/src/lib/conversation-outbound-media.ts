// SPDX-License-Identifier: AGPL-3.0-only
// Client-side validation and clipboard helpers for outbound Inbox reply attachments (#13812).
// Server magic-byte sniffing and tenancy/channel checks remain authoritative.
import {
  CONVERSATION_ATTACHMENTS_MAX,
  CONVERSATION_IMAGE_TYPES,
  CONVERSATION_OUTBOUND_FILE_TYPES,
  CONVERSATION_VIDEO_TYPES,
  conversationOutboundMediaRules,
  type ConversationKind,
  type ConversationOutboundMediaKind,
} from '@ludy/kernel-contract';

export type OutboundClientRejectReason = 'too_many' | 'unsupported_channel' | 'unsupported_type' | 'too_large';

export function outboundAcceptAttribute(provider: string, kind: ConversationKind): string {
  const rules = conversationOutboundMediaRules(provider, kind);
  if (!rules.supported) return '';
  const parts: string[] = [];
  if (rules.allowedTypes) {
    for (const k of rules.kinds) parts.push(...rules.allowedTypes[k]);
    return parts.join(',');
  }
  if (rules.kinds.includes('image')) parts.push(...CONVERSATION_IMAGE_TYPES);
  if (rules.kinds.includes('file')) parts.push(...CONVERSATION_OUTBOUND_FILE_TYPES);
  if (rules.kinds.includes('video')) parts.push(...CONVERSATION_VIDEO_TYPES);
  return parts.join(',');
}

export function inferOutboundMediaKind(file: Pick<File, 'type' | 'name'>): ConversationOutboundMediaKind | null {
  const mime = file.type.trim().toLowerCase();
  if ((CONVERSATION_IMAGE_TYPES as readonly string[]).includes(mime)) return 'image';
  if ((CONVERSATION_OUTBOUND_FILE_TYPES as readonly string[]).includes(mime)) return 'file';
  if ((CONVERSATION_VIDEO_TYPES as readonly string[]).includes(mime)) return 'video';
  // Fall back to extension only for client pre-check when OS clipboard leaves File.type blank.
  const ext = /\.([a-z0-9]{1,8})$/i.exec(file.name)?.[1]?.toLowerCase() ?? '';
  if (ext === 'jpg' || ext === 'jpeg' || ext === 'png' || ext === 'webp' || ext === 'gif') return 'image';
  if (ext === 'pdf') return 'file';
  if (ext === 'mp4' || ext === 'mov' || ext === 'webm' || ext === '3gp' || ext === '3gpp') return 'video';
  return null;
}

export function validateOutboundFileForChannel(args: {
  file: Pick<File, 'type' | 'name' | 'size'>;
  provider: string;
  kind: ConversationKind;
  existingCount: number;
}): { ok: true; mediaKind: ConversationOutboundMediaKind } | { ok: false; reason: OutboundClientRejectReason; maxBytes?: number; mediaKind?: ConversationOutboundMediaKind } {
  const rules = conversationOutboundMediaRules(args.provider, args.kind);
  if (!rules.supported) return { ok: false, reason: 'unsupported_channel' };
  if (args.existingCount >= CONVERSATION_ATTACHMENTS_MAX) return { ok: false, reason: 'too_many' };
  const mediaKind = inferOutboundMediaKind(args.file);
  if (!mediaKind || !rules.kinds.includes(mediaKind)) {
    return { ok: false, reason: 'unsupported_type', ...(mediaKind ? { mediaKind } : {}) };
  }
  const mime = args.file.type.trim().toLowerCase();
  if (rules.allowedTypes && mime !== '' && !(rules.allowedTypes[mediaKind] as readonly string[]).includes(mime)) {
    return { ok: false, reason: 'unsupported_type', mediaKind };
  }
  const maxBytes = rules.maxBytes[mediaKind];
  if (args.file.size <= 0 || args.file.size > maxBytes) {
    return { ok: false, reason: 'too_large', maxBytes, mediaKind };
  }
  return { ok: true, mediaKind };
}

export function extractClipboardMediaFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const files: File[] = [];
  if (data.items && data.items.length > 0) {
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      if (!item || item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  } else if (data.files && data.files.length > 0) {
    for (let i = 0; i < data.files.length; i++) {
      const file = data.files[i];
      if (file) files.push(file);
    }
  }
  return files;
}
