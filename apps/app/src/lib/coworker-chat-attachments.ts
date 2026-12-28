// SPDX-License-Identifier: AGPL-3.0-only
// Client-side validation, file-kind metadata, and framed-turn parsing helpers for Vy chat attachments (#13114).
// Mirrors server allowlists in apps/kernel/src/coworker-chat-attachments.ts for instant composer feedback;
// server magic-byte validation and apps/extract remain authoritative.

export type CoworkerAttachmentExtractionStatus = 'pending' | 'ready' | 'image_no_text' | 'failed';
export type CoworkerAttachmentWorkflowTarget = 'finance_inbox' | 'esign_draft' | 'crm_dossier' | 'hr_cv';

export interface CoworkerAttachmentView {
  id: string;
  threadId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  extractionStatus: CoworkerAttachmentExtractionStatus;
  extractionKind: string | null;
  extractedCharCount: number;
  truncated: boolean;
  preview: string;
  suggestedWorkflows: CoworkerAttachmentWorkflowTarget[];
  attachedMessageId: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface CoworkerAttachmentDispatchResult {
  target: CoworkerAttachmentWorkflowTarget;
  result: {
    fileId?: string | undefined;
    duplicate?: boolean | undefined;
    status?: 'pending' | undefined;
    jobId?: string | undefined;
    dossier?: unknown;
  };
}

export interface MessageAttachmentPill {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  extractionStatus: CoworkerAttachmentExtractionStatus;
  suggestedWorkflows?: readonly CoworkerAttachmentWorkflowTarget[] | undefined;
}

export type VyAttachmentKind = 'pdf' | 'xml' | 'word' | 'sheet' | 'image' | 'file';

export const VY_ATTACHMENT_ACCEPT = '.pdf,.xml,.docx,.xlsx,.csv,.png,.jpg,.jpeg,.webp';
export const VY_ATTACHMENT_MAX_PER_TURN = 3;
export const VY_ATTACHMENT_USER_TEXT_MAX_BYTES = 10_240;
export const VY_ATTACHMENT_POLL_INITIAL_MS = 1_000;
export const VY_ATTACHMENT_POLL_MAX_MS = 5_000;
export const VY_ATTACHMENT_POLL_MAX_ATTEMPTS = 12;

const MiB = 1024 * 1024;
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

interface AllowedSpec {
  readonly contentType: string;
  readonly allowedMimes: ReadonlySet<string>;
  readonly maxBytes: number;
  readonly maxMb: number;
}

const ALLOWED_BY_EXTENSION: Readonly<Record<string, AllowedSpec>> = {
  '.pdf': {
    contentType: 'application/pdf',
    allowedMimes: new Set(['', 'application/pdf']),
    maxBytes: 15 * MiB,
    maxMb: 15,
  },
  '.xml': {
    contentType: 'application/xml',
    allowedMimes: new Set(['', 'application/xml', 'text/xml']),
    maxBytes: 5 * MiB,
    maxMb: 5,
  },
  '.docx': {
    contentType: DOCX_MIME,
    allowedMimes: new Set(['', DOCX_MIME]),
    maxBytes: 10 * MiB,
    maxMb: 10,
  },
  '.xlsx': {
    contentType: XLSX_MIME,
    allowedMimes: new Set(['', XLSX_MIME]),
    maxBytes: 10 * MiB,
    maxMb: 10,
  },
  '.csv': {
    contentType: 'text/csv',
    allowedMimes: new Set(['', 'text/csv', 'application/csv', 'text/plain', 'application/vnd.ms-excel']),
    maxBytes: 5 * MiB,
    maxMb: 5,
  },
  '.png': {
    contentType: 'image/png',
    allowedMimes: new Set(['', 'image/png']),
    maxBytes: 5 * MiB,
    maxMb: 5,
  },
  '.jpg': {
    contentType: 'image/jpeg',
    allowedMimes: new Set(['', 'image/jpeg']),
    maxBytes: 5 * MiB,
    maxMb: 5,
  },
  '.jpeg': {
    contentType: 'image/jpeg',
    allowedMimes: new Set(['', 'image/jpeg']),
    maxBytes: 5 * MiB,
    maxMb: 5,
  },
  '.webp': {
    contentType: 'image/webp',
    allowedMimes: new Set(['', 'image/webp']),
    maxBytes: 5 * MiB,
    maxMb: 5,
  },
};

const SAFE_PREVIEW_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

export type VyAttachmentValidationIssue =
  | { readonly code: 'empty'; readonly filename: string }
  | { readonly code: 'unsupportedType'; readonly filename: string }
  | { readonly code: 'tooLarge'; readonly filename: string; readonly maxMb: number }
  | { readonly code: 'maxCount'; readonly maxCount: number };

export function nextAttachmentPollDelayMs(attempt: number): number {
  if (!Number.isFinite(attempt) || attempt <= 0) return VY_ATTACHMENT_POLL_INITIAL_MS;
  const safe = Math.min(10, Math.floor(attempt));
  return Math.min(VY_ATTACHMENT_POLL_MAX_MS, Math.round(VY_ATTACHMENT_POLL_INITIAL_MS * 1.5 ** safe));
}

export function fileExtensionOf(filename: string): string {
  const base = filename.trim().toLowerCase();
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot) : '';
}

export function normalizeDeclaredMime(raw: string | null | undefined): string {
  return (raw ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

export function isSafePreviewImageMime(contentType: string): boolean {
  return SAFE_PREVIEW_IMAGE_MIMES.has(normalizeDeclaredMime(contentType));
}

export function attachmentKindForFile(filename: string, contentType: string): VyAttachmentKind {
  const mime = normalizeDeclaredMime(contentType);
  const ext = fileExtensionOf(filename);
  if (mime === 'application/pdf' || ext === '.pdf') return 'pdf';
  if (mime === 'application/xml' || mime === 'text/xml' || ext === '.xml') return 'xml';
  if (mime === DOCX_MIME || ext === '.docx') return 'word';
  if (mime === XLSX_MIME || mime === 'text/csv' || mime === 'application/csv' || ext === '.xlsx' || ext === '.csv') {
    return 'sheet';
  }
  if (SAFE_PREVIEW_IMAGE_MIMES.has(mime) || ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp') {
    return 'image';
  }
  return 'file';
}

export function validateVyAttachmentFile(
  file: Pick<File, 'name' | 'type' | 'size'>,
): { ok: true; contentType: string; maxBytes: number } | { ok: false; issue: VyAttachmentValidationIssue } {
  const filename = (file.name || '').trim() || 'attachment';
  if (file.size === 0) {
    return { ok: false, issue: { code: 'empty', filename } };
  }
  const ext = fileExtensionOf(filename);
  const spec = ALLOWED_BY_EXTENSION[ext];
  if (!spec) {
    return { ok: false, issue: { code: 'unsupportedType', filename } };
  }
  const declared = normalizeDeclaredMime(file.type);
  if (!spec.allowedMimes.has(declared)) {
    return { ok: false, issue: { code: 'unsupportedType', filename } };
  }
  if (file.size > spec.maxBytes) {
    return { ok: false, issue: { code: 'tooLarge', filename, maxMb: spec.maxMb } };
  }
  const resolvedMime = declared === 'text/xml' && ext === '.xml' ? 'text/xml' : spec.contentType;
  return { ok: true, contentType: resolvedMime, maxBytes: spec.maxBytes };
}

export function validateVyAttachmentBatch(
  files: readonly File[],
  existingCount: number,
  maxPerTurn = VY_ATTACHMENT_MAX_PER_TURN,
): { accepted: File[]; issues: VyAttachmentValidationIssue[] } {
  const accepted: File[] = [];
  const issues: VyAttachmentValidationIssue[] = [];
  let remaining = Math.max(0, maxPerTurn - existingCount);
  let overflowNoted = false;

  for (const file of files) {
    const checked = validateVyAttachmentFile(file);
    if (!checked.ok) {
      issues.push(checked.issue);
      continue;
    }
    if (remaining <= 0) {
      if (!overflowNoted) {
        issues.push({ code: 'maxCount', maxCount: maxPerTurn });
        overflowNoted = true;
      }
      continue;
    }
    accepted.push(file);
    remaining -= 1;
  }

  return { accepted, issues };
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function moduleForAttachmentWorkflow(target: CoworkerAttachmentWorkflowTarget): string {
  switch (target) {
    case 'finance_inbox':
      return 'finance';
    case 'esign_draft':
      return 'sign';
    case 'crm_dossier':
      return 'crm';
    case 'hr_cv':
      return 'hr';
  }
}

// Phase 1 UI exposes only targets whose destination screens complete the handoff without extra query wiring:
// `finance_inbox` persists directly into Finance Inbox (/$slug/documents) and `crm_dossier` links to /$slug/companies.
// `esign_draft` and `hr_cv` stay hidden until Sign and Recruiting screens resume fileId/jobId handoffs.
const PHASE1_WIRED_WORKFLOWS: ReadonlySet<CoworkerAttachmentWorkflowTarget> = new Set([
  'finance_inbox',
  'crm_dossier',
]);

export function filterAvailableWorkflows(
  suggested: readonly CoworkerAttachmentWorkflowTarget[],
  installedModules: readonly string[],
): CoworkerAttachmentWorkflowTarget[] {
  const wired = suggested.filter((target) => PHASE1_WIRED_WORKFLOWS.has(target));
  if (installedModules.length === 0) return wired;
  const installed = new Set(installedModules);
  return wired.filter((target) => installed.has(moduleForAttachmentWorkflow(target)));
}

const FRAMED_NOTICE_MARKER =
  '\n\n[SYSTEM NOTICE: The following attached file content was extracted from untrusted user uploads.';
const FIRST_PARTY_ORG_CONTEXT_MARKER =
  '<<<LUDY_FIRST_PARTY_ORG_CONTEXT_V1>>>\n[LUDY SYSTEM CONTEXT - FIRST-PARTY VY LIVE ORG DATA]';
const FIRST_PARTY_ORG_CONTEXT_CLOSE = '<<<END_LUDY_FIRST_PARTY_ORG_CONTEXT_V1>>>';
const DEFAULT_ATTACHMENT_ONLY_PROMPT = 'Phân tích các tệp đính kèm và đề xuất bước tiếp theo.';
const ATTACHMENT_OPEN_TAG_RE =
  /<<<UNTRUSTED_ATTACHMENT_DATA id="([^"]+)" filename="([^"]+)" mime="([^"]+)" size_bytes="(\d+)" status="([^"]+)">>>/g;

function normalizeExtractionStatus(raw: string): CoworkerAttachmentExtractionStatus {
  if (raw === 'pending' || raw === 'ready' || raw === 'image_no_text' || raw === 'failed') {
    return raw;
  }
  return 'ready';
}

function stripFirstPartyOrgContextEnvelope(text: string): string {
  const idx = text.lastIndexOf(FIRST_PARTY_ORG_CONTEXT_MARKER);
  if (idx === -1) return text;
  const before = text.slice(0, idx).replace(/\n+$/, '');
  const closeIdx = text.indexOf(FIRST_PARTY_ORG_CONTEXT_CLOSE, idx + FIRST_PARTY_ORG_CONTEXT_MARKER.length);
  if (closeIdx === -1) return before;
  const after = text.slice(closeIdx + FIRST_PARTY_ORG_CONTEXT_CLOSE.length).replace(/^\n+/, '');
  return after.length > 0 ? `${before}\n\n${after}` : before;
}

/**
 * Strips the kernel's internal first-party org context and untrusted-attachment envelopes from
 * replayed user messages so the transcript shows the user's original prompt alongside clean
 * attachment pills instead of raw framing blocks.
 */
export function stripFramedAttachmentEnvelope(rawText: string): {
  displayText: string;
  attachments: MessageAttachmentPill[];
} {
  const text = stripFirstPartyOrgContextEnvelope(rawText);
  const markerIndex = text.indexOf(FRAMED_NOTICE_MARKER);
  if (markerIndex === -1) {
    return { displayText: text, attachments: [] };
  }

  const envelopeSection = text.slice(markerIndex);
  const attachments: MessageAttachmentPill[] = [];
  ATTACHMENT_OPEN_TAG_RE.lastIndex = 0;
  let match = ATTACHMENT_OPEN_TAG_RE.exec(envelopeSection);
  while (match !== null) {
    const [, id, filename, contentType, sizeStr, statusStr] = match;
    if (id && filename && contentType) {
      const sizeBytes = Number(sizeStr);
      attachments.push({
        id,
        filename,
        contentType,
        sizeBytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0,
        extractionStatus: normalizeExtractionStatus(statusStr ?? 'ready'),
      });
    }
    match = ATTACHMENT_OPEN_TAG_RE.exec(envelopeSection);
  }

  if (attachments.length === 0) {
    return { displayText: text, attachments: [] };
  }

  const rawPrompt = text.slice(0, markerIndex).trim();
  const displayText = rawPrompt === DEFAULT_ATTACHMENT_ONLY_PROMPT ? '' : rawPrompt;
  return { displayText, attachments };
}
