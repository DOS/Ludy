// SPDX-License-Identifier: AGPL-3.0-only
// Encrypted Keychain-chunked offline read cache for Mobile Visual Deliverable Proofing (Wave 39A Slice 1, issue #12299).
// Strictly scoped by (serverUrl, orgId, orgSlug, userId) and projectId, sanitized for read-only offline viewing
// (never persists raw image/PDF bytes, base64 data URIs, auth tokens, or portal capability tokens),
// with generation/epoch isolation, bounded LRU per-project retention, and complete wipe on org switch or sign-out.

import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';

const META_KEY = 'ludy.teamwork.proofs.meta.v1';
const STAGE_KEY = 'ludy.teamwork.proofs.stage.v1';
const VERIFIED_ORG_KEY = 'ludy.teamwork.proofs.org.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.proofs.v1.';

const CACHE_VERSION = 1;
const MAX_CHUNKS = 48;
export const MAX_PROOFS_CACHE_CHUNK_BYTES = 1600;
export const MAX_CACHED_PROOFS_PROJECTS = 4;
export const MAX_CACHED_PROOFS_PER_PROJECT = 60;
export const MAX_CACHED_DETAILS_PER_PROJECT = 6;
export const MAX_CACHED_REVISIONS_PER_PROOF = 20;
export const MAX_CACHED_PINS_PER_PROOF = 100;
const MAX_TEXT_LEN = 220;
const MAX_BODY_LEN = 400;

export type CachedProofKind = 'design' | 'document' | 'video_frame' | 'cad' | 'other';
export type CachedProofStatus = 'draft' | 'in_review' | 'changes_requested' | 'approved' | 'archived';
export type CachedProofDecision = 'approved' | 'changes_requested';
export type CachedProofDecidedVia = 'internal' | 'portal';
export type CachedProofAllowedMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf';
export type CachedProofPinAuthorKind = 'member' | 'client';
export type CachedProofPinStatus = 'open' | 'resolved';

export interface CachedProofSummary {
  total: number;
  draft: number;
  inReview: number;
  changesRequested: number;
  approved: number;
  archived: number;
  portalVisibleCount: number;
  openPinCount: number;
}

export interface CachedProofItem {
  id: string;
  projectId: string;
  seqNo: number;
  code: string;
  title: string;
  description: string | null;
  deliverableKind: CachedProofKind;
  status: CachedProofStatus;
  portalVisible: boolean;
  currentRevisionNo: number;
  revisionCount: number;
  openPinCount: number;
  totalPinCount: number;
  latestRevisionId: string | null;
  latestFilename: string | null;
  latestContentType: CachedProofAllowedMime | null;
  decision: CachedProofDecision | null;
  decisionRevisionId: string | null;
  decisionNote: string | null;
  decidedVia: CachedProofDecidedVia | null;
  decidedByUserId: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  tainted: boolean;
  archivedAt: string | null;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CachedProofRevisionItem {
  id: string;
  projectId: string;
  proofId: string;
  revisionNo: number;
  filename: string;
  contentType: CachedProofAllowedMime;
  sizeBytes: number;
  sha256: string;
  pageCount: number;
  notes: string | null;
  uploadedBy: string | null;
  uploadedByName: string | null;
  createdAt: string;
}

export interface CachedProofPinItem {
  id: string;
  projectId: string;
  proofId: string;
  revisionId: string;
  pinNo: number;
  pageNo: number;
  xPct: string;
  yPct: string;
  body: string;
  authorKind: CachedProofPinAuthorKind;
  authorName: string;
  status: CachedProofPinStatus;
  resolvedBy: string | null;
  resolvedByName: string | null;
  resolvedAt: string | null;
  linkedTaskId: string | null;
  tainted: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CachedProofDetailSnapshot {
  proof: CachedProofItem;
  revisions: CachedProofRevisionItem[];
  pins: CachedProofPinItem[];
  canManage: boolean;
  savedAt: number;
}

export interface CachedProjectProofsSnapshot {
  projectId: string;
  projectName: string;
  savedAt: number;
  canManage: boolean;
  total: number;
  summary: CachedProofSummary;
  items: CachedProofItem[];
  truncated: boolean;
  details: CachedProofDetailSnapshot[];
}

export interface CachedTeamworkProofsSnapshot {
  v: 1;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  projects: CachedProjectProofsSnapshot[];
}

export interface TeamworkProofsCacheScope {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
}

export interface TeamworkProofsCache {
  epoch(): number;
  load(scope: { serverUrl: string; orgId: string; orgSlug: string; userId: string }): Promise<CachedTeamworkProofsSnapshot | null>;
  loadProject(
    scope: { serverUrl: string; orgId: string; orgSlug: string; userId: string },
    projectId: string,
  ): Promise<CachedProjectProofsSnapshot | null>;
  loadByVerifiedSlug(
    serverUrl: string,
    orgSlug: string,
    userId: string | null | undefined,
  ): Promise<CachedTeamworkProofsSnapshot | null>;
  saveProject(
    scope: TeamworkProofsCacheScope,
    project: CachedProjectProofsSnapshot,
    options?: { expectedEpoch?: number },
  ): Promise<CachedTeamworkProofsSnapshot | null>;
  saveProofDetail(
    scope: TeamworkProofsCacheScope,
    projectId: string,
    detail: CachedProofDetailSnapshot,
    options?: { expectedEpoch?: number },
  ): Promise<CachedTeamworkProofsSnapshot | null>;
  removeProject(
    scope: { serverUrl: string; orgId: string; orgSlug: string; userId: string },
    projectId: string,
  ): Promise<void>;
  removeProofDetail(
    scope: { serverUrl: string; orgId: string; orgSlug: string; userId: string },
    projectId: string,
    proofId: string,
    options?: { removeFromItems?: boolean },
  ): Promise<void>;
  clearScope(scope: { serverUrl: string; orgId: string; orgSlug: string; userId: string }): Promise<void>;
  clear(): Promise<void>;
}

interface CacheMeta {
  v: 1;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  chunks: number;
}

interface CacheStage {
  v: 1;
  gen: number;
  chunks: number;
  prevGen?: number;
  prevChunks?: number;
}

interface VerifiedOrgRecord {
  v: 1;
  serverUrl: string;
  orgSlug: string;
  userId: string;
  orgId: string;
}

const VALID_KINDS: ReadonlySet<string> = new Set(['design', 'document', 'video_frame', 'cad', 'other']);
const VALID_STATUSES: ReadonlySet<string> = new Set([
  'draft',
  'in_review',
  'changes_requested',
  'approved',
  'archived',
]);
const VALID_DECISIONS: ReadonlySet<string> = new Set(['approved', 'changes_requested']);
const VALID_DECIDED_VIAS: ReadonlySet<string> = new Set(['internal', 'portal']);
const VALID_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
]);
const VALID_PIN_AUTHORS: ReadonlySet<string> = new Set(['member', 'client']);
const VALID_PIN_STATUSES: ReadonlySet<string> = new Set(['open', 'resolved']);
const COORD_RE = /^(?:100(?:\.0{1,4})?|(?:\d{1,2})(?:\.\d{1,4})?)$/;

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function clipText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLen);
}

function clipNullableText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

function sanitizeSummary(raw: unknown): CachedProofSummary {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      total: 0,
      draft: 0,
      inReview: 0,
      changesRequested: 0,
      approved: 0,
      archived: 0,
      portalVisibleCount: 0,
      openPinCount: 0,
    };
  }
  const o = raw as Record<string, unknown>;
  const count = (k: string) => (isFiniteNonNegInt(o[k]) ? (o[k] as number) : 0);
  return {
    total: count('total'),
    draft: count('draft'),
    inReview: count('inReview'),
    changesRequested: count('changesRequested'),
    approved: count('approved'),
    archived: count('archived'),
    portalVisibleCount: count('portalVisibleCount'),
    openPinCount: count('openPinCount'),
  };
}

function sanitizeProofItem(raw: unknown): CachedProofItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(o['id']) ||
    !isNonEmptyString(o['projectId']) ||
    !isNonEmptyString(o['code']) ||
    !isNonEmptyString(o['title']) ||
    !isNonEmptyString(o['createdAt']) ||
    !isNonEmptyString(o['updatedAt']) ||
    typeof o['deliverableKind'] !== 'string' ||
    !VALID_KINDS.has(o['deliverableKind']) ||
    typeof o['status'] !== 'string' ||
    !VALID_STATUSES.has(o['status'])
  ) {
    return null;
  }
  const latestMime =
    typeof o['latestContentType'] === 'string' && VALID_MIMES.has(o['latestContentType'])
      ? (o['latestContentType'] as CachedProofAllowedMime)
      : null;
  const decision =
    typeof o['decision'] === 'string' && VALID_DECISIONS.has(o['decision'])
      ? (o['decision'] as CachedProofDecision)
      : null;
  const decidedVia =
    typeof o['decidedVia'] === 'string' && VALID_DECIDED_VIAS.has(o['decidedVia'])
      ? (o['decidedVia'] as CachedProofDecidedVia)
      : null;
  return {
    id: o['id'].trim(),
    projectId: o['projectId'].trim(),
    seqNo: isFiniteNonNegInt(o['seqNo']) && o['seqNo'] > 0 ? o['seqNo'] : 1,
    code: clipText(o['code'], 32),
    title: clipText(o['title'], MAX_TEXT_LEN),
    description: clipNullableText(o['description'], MAX_BODY_LEN),
    deliverableKind: o['deliverableKind'] as CachedProofKind,
    status: o['status'] as CachedProofStatus,
    portalVisible: o['portalVisible'] === true,
    currentRevisionNo: isFiniteNonNegInt(o['currentRevisionNo']) ? o['currentRevisionNo'] : 0,
    revisionCount: isFiniteNonNegInt(o['revisionCount']) ? o['revisionCount'] : 0,
    openPinCount: isFiniteNonNegInt(o['openPinCount']) ? o['openPinCount'] : 0,
    totalPinCount: isFiniteNonNegInt(o['totalPinCount']) ? o['totalPinCount'] : 0,
    latestRevisionId: isNonEmptyString(o['latestRevisionId']) ? o['latestRevisionId'].trim() : null,
    latestFilename: clipNullableText(o['latestFilename'], MAX_TEXT_LEN),
    latestContentType: latestMime,
    decision,
    decisionRevisionId: isNonEmptyString(o['decisionRevisionId']) ? o['decisionRevisionId'].trim() : null,
    decisionNote: clipNullableText(o['decisionNote'], MAX_BODY_LEN),
    decidedVia,
    decidedByUserId: isNonEmptyString(o['decidedByUserId']) ? o['decidedByUserId'].trim() : null,
    decidedByName: clipNullableText(o['decidedByName'], 120),
    decidedAt: isNonEmptyString(o['decidedAt']) ? o['decidedAt'].trim() : null,
    tainted: o['tainted'] === true,
    archivedAt: isNonEmptyString(o['archivedAt']) ? o['archivedAt'].trim() : null,
    createdBy: isNonEmptyString(o['createdBy']) ? o['createdBy'].trim() : null,
    createdByName: clipNullableText(o['createdByName'], 120),
    createdAt: o['createdAt'].trim(),
    updatedAt: o['updatedAt'].trim(),
  };
}

function sanitizeRevisionItem(raw: unknown): CachedProofRevisionItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(o['id']) ||
    !isNonEmptyString(o['projectId']) ||
    !isNonEmptyString(o['proofId']) ||
    !isNonEmptyString(o['filename']) ||
    !isNonEmptyString(o['sha256']) ||
    !isNonEmptyString(o['createdAt']) ||
    typeof o['contentType'] !== 'string' ||
    !VALID_MIMES.has(o['contentType']) ||
    !isFiniteNonNegInt(o['revisionNo']) ||
    o['revisionNo'] <= 0 ||
    !isFiniteNonNegInt(o['sizeBytes']) ||
    o['sizeBytes'] <= 0
  ) {
    return null;
  }
  return {
    id: o['id'].trim(),
    projectId: o['projectId'].trim(),
    proofId: o['proofId'].trim(),
    revisionNo: o['revisionNo'],
    filename: clipText(o['filename'], MAX_TEXT_LEN),
    contentType: o['contentType'] as CachedProofAllowedMime,
    sizeBytes: o['sizeBytes'],
    sha256: o['sha256'].trim().slice(0, 64),
    pageCount: isFiniteNonNegInt(o['pageCount']) && o['pageCount'] > 0 ? o['pageCount'] : 1,
    notes: clipNullableText(o['notes'], MAX_BODY_LEN),
    uploadedBy: isNonEmptyString(o['uploadedBy']) ? o['uploadedBy'].trim() : null,
    uploadedByName: clipNullableText(o['uploadedByName'], 120),
    createdAt: o['createdAt'].trim(),
  };
}

function sanitizePinItem(raw: unknown): CachedProofPinItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(o['id']) ||
    !isNonEmptyString(o['projectId']) ||
    !isNonEmptyString(o['proofId']) ||
    !isNonEmptyString(o['revisionId']) ||
    !isNonEmptyString(o['body']) ||
    !isNonEmptyString(o['authorName']) ||
    !isNonEmptyString(o['createdAt']) ||
    !isNonEmptyString(o['updatedAt']) ||
    typeof o['xPct'] !== 'string' ||
    !COORD_RE.test(o['xPct'].trim()) ||
    typeof o['yPct'] !== 'string' ||
    !COORD_RE.test(o['yPct'].trim()) ||
    typeof o['authorKind'] !== 'string' ||
    !VALID_PIN_AUTHORS.has(o['authorKind']) ||
    typeof o['status'] !== 'string' ||
    !VALID_PIN_STATUSES.has(o['status'])
  ) {
    return null;
  }
  return {
    id: o['id'].trim(),
    projectId: o['projectId'].trim(),
    proofId: o['proofId'].trim(),
    revisionId: o['revisionId'].trim(),
    pinNo: isFiniteNonNegInt(o['pinNo']) && o['pinNo'] > 0 ? o['pinNo'] : 1,
    pageNo: isFiniteNonNegInt(o['pageNo']) && o['pageNo'] > 0 ? o['pageNo'] : 1,
    xPct: o['xPct'].trim(),
    yPct: o['yPct'].trim(),
    body: clipText(o['body'], MAX_BODY_LEN),
    authorKind: o['authorKind'] as CachedProofPinAuthorKind,
    authorName: clipText(o['authorName'], 120),
    status: o['status'] as CachedProofPinStatus,
    resolvedBy: isNonEmptyString(o['resolvedBy']) ? o['resolvedBy'].trim() : null,
    resolvedByName: clipNullableText(o['resolvedByName'], 120),
    resolvedAt: isNonEmptyString(o['resolvedAt']) ? o['resolvedAt'].trim() : null,
    linkedTaskId: isNonEmptyString(o['linkedTaskId']) ? o['linkedTaskId'].trim() : null,
    tainted: o['tainted'] === true,
    createdBy: isNonEmptyString(o['createdBy']) ? o['createdBy'].trim() : null,
    createdAt: o['createdAt'].trim(),
    updatedAt: o['updatedAt'].trim(),
  };
}

function sanitizeDetailSnapshot(raw: unknown): CachedProofDetailSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const proof = sanitizeProofItem(o['proof']);
  if (!proof) return null;
  const revisionsRaw = Array.isArray(o['revisions']) ? o['revisions'] : [];
  const revisions: CachedProofRevisionItem[] = [];
  for (const item of revisionsRaw) {
    if (revisions.length >= MAX_CACHED_REVISIONS_PER_PROOF) break;
    const clean = sanitizeRevisionItem(item);
    if (clean && clean.proofId === proof.id) revisions.push(clean);
  }
  const pinsRaw = Array.isArray(o['pins']) ? o['pins'] : [];
  const pins: CachedProofPinItem[] = [];
  for (const item of pinsRaw) {
    if (pins.length >= MAX_CACHED_PINS_PER_PROOF) break;
    const clean = sanitizePinItem(item);
    if (clean && clean.proofId === proof.id) pins.push(clean);
  }
  return {
    proof,
    revisions,
    pins,
    canManage: o['canManage'] === true,
    savedAt: typeof o['savedAt'] === 'number' && Number.isFinite(o['savedAt']) ? o['savedAt'] : Date.now(),
  };
}

function sanitizeProjectSnapshot(raw: unknown): CachedProjectProofsSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!isNonEmptyString(o['projectId']) || !isNonEmptyString(o['projectName'])) {
    return null;
  }
  const projectId = o['projectId'].trim();
  const itemsRaw = Array.isArray(o['items']) ? o['items'] : [];
  const items: CachedProofItem[] = [];
  for (const item of itemsRaw) {
    if (items.length >= MAX_CACHED_PROOFS_PER_PROJECT) break;
    const clean = sanitizeProofItem(item);
    if (clean && clean.projectId === projectId) items.push(clean);
  }
  const detailsRaw = Array.isArray(o['details']) ? o['details'] : [];
  const details: CachedProofDetailSnapshot[] = [];
  const seenDetailIds = new Set<string>();
  for (const d of detailsRaw) {
    if (details.length >= MAX_CACHED_DETAILS_PER_PROJECT) break;
    const clean = sanitizeDetailSnapshot(d);
    if (clean && clean.proof.projectId === projectId && !seenDetailIds.has(clean.proof.id)) {
      seenDetailIds.add(clean.proof.id);
      details.push(clean);
    }
  }
  return {
    projectId,
    projectName: clipText(o['projectName'], MAX_TEXT_LEN),
    savedAt: typeof o['savedAt'] === 'number' && Number.isFinite(o['savedAt']) ? o['savedAt'] : Date.now(),
    canManage: o['canManage'] === true,
    total: isFiniteNonNegInt(o['total']) ? o['total'] : items.length,
    summary: sanitizeSummary(o['summary']),
    items,
    truncated: o['truncated'] === true || itemsRaw.length > items.length,
    details,
  };
}

function sanitizeSnapshot(
  raw: Omit<CachedTeamworkProofsSnapshot, 'v'>,
): CachedTeamworkProofsSnapshot {
  const projects: CachedProjectProofsSnapshot[] = [];
  const seen = new Set<string>();
  for (const proj of raw.projects) {
    if (projects.length >= MAX_CACHED_PROOFS_PROJECTS) break;
    const clean = sanitizeProjectSnapshot(proj);
    if (clean && !seen.has(clean.projectId)) {
      seen.add(clean.projectId);
      projects.push(clean);
    }
  }
  return {
    v: CACHE_VERSION,
    serverUrl: raw.serverUrl.trim(),
    orgId: raw.orgId.trim(),
    orgSlug: raw.orgSlug.trim(),
    userId: raw.userId.trim(),
    savedAt: Number.isFinite(raw.savedAt) ? raw.savedAt : Date.now(),
    projects,
  };
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function splitUtf8Chunks(serialized: string, maxBytes: number): string[] {
  if (!serialized) return [''];
  const chunks: string[] = [];
  let start = 0;
  let bytes = 0;
  let i = 0;
  while (i < serialized.length) {
    const code = serialized.charCodeAt(i);
    let charUnits = 1;
    let charBytes = 1;
    if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < serialized.length) {
      const next = serialized.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charUnits = 2;
        charBytes = 4;
      } else {
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes && i > start) {
      chunks.push(serialized.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += charBytes;
    i += charUnits;
  }
  if (start < serialized.length) {
    chunks.push(serialized.slice(start));
  }
  return chunks;
}

function fitChunksBudget(
  snapshot: CachedTeamworkProofsSnapshot,
): { fitted: CachedTeamworkProofsSnapshot; chunks: string[] } | null {
  let candidate: CachedTeamworkProofsSnapshot = {
    ...snapshot,
    projects: snapshot.projects.map((p) => ({
      ...p,
      items: [...p.items],
      details: p.details.map((d) => ({
        ...d,
        revisions: [...d.revisions],
        pins: [...d.pins],
      })),
    })),
  };

  for (let pass = 0; pass < 32; pass += 1) {
    const json = JSON.stringify(candidate);
    if (utf8ByteLength(json) <= MAX_CHUNKS * MAX_PROOFS_CACHE_CHUNK_BYTES) {
      const chunks = splitUtf8Chunks(json, MAX_PROOFS_CACHE_CHUNK_BYTES);
      if (chunks.length <= MAX_CHUNKS) {
        return { fitted: candidate, chunks };
      }
    }
    // Trim oldest non-first project first, then detail pins/details, then items.
    if (candidate.projects.length > 1) {
      candidate = {
        ...candidate,
        projects: candidate.projects.slice(0, candidate.projects.length - 1),
      };
      continue;
    }
    const primary = candidate.projects[0];
    if (!primary) return null;
    if (primary.details.length > 1) {
      candidate = {
        ...candidate,
        projects: [{ ...primary, details: primary.details.slice(0, primary.details.length - 1) }],
      };
      continue;
    }
    if (primary.details.length === 1 && (primary.details[0]?.pins.length ?? 0) > 10) {
      const detail = primary.details[0]!;
      candidate = {
        ...candidate,
        projects: [
          {
            ...primary,
            details: [{ ...detail, pins: detail.pins.slice(0, Math.floor(detail.pins.length / 2)) }],
          },
        ],
      };
      continue;
    }
    if (primary.details.length === 1) {
      candidate = {
        ...candidate,
        projects: [{ ...primary, details: [] }],
      };
      continue;
    }
    if (primary.items.length > 1) {
      candidate = {
        ...candidate,
        projects: [
          {
            ...primary,
            items: primary.items.slice(0, Math.max(1, Math.floor(primary.items.length / 2))),
            truncated: true,
          },
        ],
      };
      continue;
    }
    return null;
  }
  return null;
}

function parseMeta(raw: string | null): CacheMeta | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (
      o['v'] !== CACHE_VERSION ||
      !isFiniteNonNegInt(o['gen']) ||
      o['gen'] <= 0 ||
      !isNonEmptyString(o['serverUrl']) ||
      !isNonEmptyString(o['orgId']) ||
      !isNonEmptyString(o['orgSlug']) ||
      !isNonEmptyString(o['userId']) ||
      typeof o['savedAt'] !== 'number' ||
      !Number.isFinite(o['savedAt']) ||
      !isFiniteNonNegInt(o['chunks']) ||
      o['chunks'] <= 0 ||
      o['chunks'] > MAX_CHUNKS
    ) {
      return null;
    }
    return {
      v: CACHE_VERSION,
      gen: o['gen'],
      serverUrl: o['serverUrl'].trim(),
      orgId: o['orgId'].trim(),
      orgSlug: o['orgSlug'].trim(),
      userId: o['userId'].trim(),
      savedAt: o['savedAt'],
      chunks: o['chunks'],
    };
  } catch {
    return null;
  }
}

function parseStage(raw: string | null): CacheStage | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (
      o['v'] !== CACHE_VERSION ||
      !isFiniteNonNegInt(o['gen']) ||
      o['gen'] <= 0 ||
      !isFiniteNonNegInt(o['chunks']) ||
      o['chunks'] <= 0 ||
      o['chunks'] > MAX_CHUNKS
    ) {
      return null;
    }
    return {
      v: CACHE_VERSION,
      gen: o['gen'],
      chunks: o['chunks'],
      ...(isFiniteNonNegInt(o['prevGen']) && o['prevGen'] > 0 ? { prevGen: o['prevGen'] } : {}),
      ...(isFiniteNonNegInt(o['prevChunks']) && o['prevChunks'] > 0
        ? { prevChunks: o['prevChunks'] }
        : {}),
    };
  } catch {
    return null;
  }
}

function parseVerifiedOrg(raw: string | null): VerifiedOrgRecord | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (
      o['v'] !== CACHE_VERSION ||
      !isNonEmptyString(o['serverUrl']) ||
      !isNonEmptyString(o['orgSlug']) ||
      !isNonEmptyString(o['userId']) ||
      !isNonEmptyString(o['orgId'])
    ) {
      return null;
    }
    return {
      v: CACHE_VERSION,
      serverUrl: o['serverUrl'].trim(),
      orgSlug: o['orgSlug'].trim(),
      userId: o['userId'].trim(),
      orgId: o['orgId'].trim(),
    };
  } catch {
    return null;
  }
}

function parseSnapshot(raw: unknown): CachedTeamworkProofsSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (
    o['v'] !== CACHE_VERSION ||
    !isNonEmptyString(o['serverUrl']) ||
    !isNonEmptyString(o['orgId']) ||
    !isNonEmptyString(o['orgSlug']) ||
    !isNonEmptyString(o['userId']) ||
    typeof o['savedAt'] !== 'number' ||
    !Number.isFinite(o['savedAt']) ||
    !Array.isArray(o['projects'])
  ) {
    return null;
  }
  return sanitizeSnapshot({
    serverUrl: o['serverUrl'],
    orgId: o['orgId'],
    orgSlug: o['orgSlug'],
    userId: o['userId'],
    savedAt: o['savedAt'],
    projects: o['projects'] as CachedProjectProofsSnapshot[],
  });
}

export function createTeamworkProofsCache(store: KeyValue): TeamworkProofsCache {
  let queue: Promise<unknown> = Promise.resolve();
  let clearEpoch = 0;
  let highestGen = 0;

  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn, fn);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function readMeta(): Promise<CacheMeta | null> {
    return parseMeta(await store.get(META_KEY));
  }

  async function readStage(): Promise<CacheStage | null> {
    return parseStage(await store.get(STAGE_KEY));
  }

  async function readVerifiedOrg(): Promise<VerifiedOrgRecord | null> {
    return parseVerifiedOrg(await store.get(VERIFIED_ORG_KEY));
  }

  async function deleteChunks(gen: number, count: number): Promise<void> {
    const bounded = Math.min(Math.max(0, count), MAX_CHUNKS);
    for (let i = 0; i < bounded; i += 1) {
      await store.remove(chunkKey(gen, i));
    }
  }

  async function cleanupStaged(): Promise<void> {
    const stage = await readStage();
    if (!stage) return;
    const meta = await readMeta();
    if (meta && meta.gen === stage.gen) {
      if (stage.prevGen !== undefined && stage.prevChunks !== undefined && stage.prevGen !== stage.gen) {
        await deleteChunks(stage.prevGen, stage.prevChunks);
      }
    } else {
      await deleteChunks(stage.gen, stage.chunks);
    }
    await store.remove(STAGE_KEY);
  }

  async function clearUnlocked(): Promise<void> {
    const [meta, stage] = await Promise.all([readMeta(), readStage()]);
    if (meta) {
      highestGen = Math.max(highestGen, meta.gen);
      await deleteChunks(meta.gen, meta.chunks);
    }
    if (stage) {
      highestGen = Math.max(highestGen, stage.gen);
      await deleteChunks(stage.gen, stage.chunks);
      if (stage.prevGen !== undefined && stage.prevChunks !== undefined) {
        await deleteChunks(stage.prevGen, stage.prevChunks);
      }
    }
    await Promise.all([
      store.remove(META_KEY),
      store.remove(STAGE_KEY),
      store.remove(VERIFIED_ORG_KEY),
    ]);
  }

  async function loadUnlocked(scope: {
    serverUrl: string;
    orgId: string;
    orgSlug: string;
    userId: string;
  }): Promise<CachedTeamworkProofsSnapshot | null> {
    await cleanupStaged();
    const meta = await readMeta();
    if (!meta) return null;
    highestGen = Math.max(highestGen, meta.gen);
    if (
      meta.serverUrl !== scope.serverUrl.trim() ||
      meta.orgId !== scope.orgId.trim() ||
      meta.orgSlug !== scope.orgSlug.trim() ||
      meta.userId !== scope.userId.trim()
    ) {
      return null;
    }
    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await store.get(chunkKey(meta.gen, i));
      if (part === null) {
        await clearUnlocked();
        return null;
      }
      parts.push(part);
    }
    try {
      const parsed = parseSnapshot(JSON.parse(parts.join('')));
      if (
        !parsed ||
        parsed.serverUrl !== meta.serverUrl ||
        parsed.orgId !== meta.orgId ||
        parsed.orgSlug !== meta.orgSlug ||
        parsed.userId !== meta.userId
      ) {
        await clearUnlocked();
        return null;
      }
      return parsed;
    } catch {
      await clearUnlocked();
      return null;
    }
  }

  async function writeSnapshotUnlocked(
    snapshot: Omit<CachedTeamworkProofsSnapshot, 'v'>,
  ): Promise<CachedTeamworkProofsSnapshot | null> {
    await cleanupStaged();
    const sanitized = sanitizeSnapshot(snapshot);
    const budget = fitChunksBudget(sanitized);
    if (!budget) return null;

    const prevMeta = await readMeta();
    const prevGen = prevMeta?.gen;
    const prevChunks = prevMeta?.chunks;
    const nextGen = Math.max(highestGen, prevGen ?? 0) + 1;
    highestGen = nextGen;

    const stage: CacheStage = {
      v: CACHE_VERSION,
      gen: nextGen,
      chunks: budget.chunks.length,
      ...(prevGen !== undefined && prevChunks !== undefined ? { prevGen, prevChunks } : {}),
    };
    await store.set(STAGE_KEY, JSON.stringify(stage));

    for (let i = 0; i < budget.chunks.length; i += 1) {
      await store.set(chunkKey(nextGen, i), budget.chunks[i] ?? '');
    }

    const meta: CacheMeta = {
      v: CACHE_VERSION,
      gen: nextGen,
      serverUrl: budget.fitted.serverUrl,
      orgId: budget.fitted.orgId,
      orgSlug: budget.fitted.orgSlug,
      userId: budget.fitted.userId,
      savedAt: budget.fitted.savedAt,
      chunks: budget.chunks.length,
    };
    await store.set(META_KEY, JSON.stringify(meta));

    const verified: VerifiedOrgRecord = {
      v: CACHE_VERSION,
      serverUrl: budget.fitted.serverUrl,
      orgSlug: budget.fitted.orgSlug,
      userId: budget.fitted.userId,
      orgId: budget.fitted.orgId,
    };
    await store.set(VERIFIED_ORG_KEY, JSON.stringify(verified));

    if (prevGen !== undefined && prevChunks !== undefined && prevGen !== nextGen) {
      await deleteChunks(prevGen, prevChunks);
    }
    await store.remove(STAGE_KEY);
    return budget.fitted;
  }

  return {
    epoch() {
      return clearEpoch;
    },

    load(scope) {
      return serialize(() => loadUnlocked(scope));
    },

    loadProject(scope, projectId) {
      return serialize(async () => {
        const snap = await loadUnlocked(scope);
        if (!snap) return null;
        return snap.projects.find((p) => p.projectId === projectId.trim()) ?? null;
      });
    },

    loadByVerifiedSlug(serverUrl, orgSlug, userId) {
      return serialize(async () => {
        if (!isNonEmptyString(userId)) return null;
        const verified = await readVerifiedOrg();
        if (
          !verified ||
          verified.serverUrl !== serverUrl.trim() ||
          verified.orgSlug !== orgSlug.trim() ||
          verified.userId !== userId.trim()
        ) {
          return null;
        }
        return loadUnlocked({
          serverUrl: verified.serverUrl,
          orgId: verified.orgId,
          orgSlug: verified.orgSlug,
          userId: verified.userId,
        });
      });
    },

    saveProject(scope, project, options) {
      return serialize(async () => {
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== clearEpoch) {
          return null;
        }
        const sanitizedProject = sanitizeProjectSnapshot(project);
        if (!sanitizedProject) return null;
        const existing = await loadUnlocked(scope);
        const existingProject = existing?.projects.find(
          (p) => p.projectId === sanitizedProject.projectId,
        );
        // Preserve already-cached proof details if caller passed empty details array during list refresh.
        const mergedDetails =
          sanitizedProject.details.length > 0
            ? sanitizedProject.details
            : (existingProject?.details ?? []);
        const mergedProject: CachedProjectProofsSnapshot = {
          ...sanitizedProject,
          details: mergedDetails,
        };
        const others = (existing?.projects ?? []).filter(
          (p) => p.projectId !== sanitizedProject.projectId,
        );
        return writeSnapshotUnlocked({
          serverUrl: scope.serverUrl,
          orgId: scope.orgId,
          orgSlug: scope.orgSlug,
          userId: scope.userId,
          savedAt: sanitizedProject.savedAt,
          projects: [mergedProject, ...others],
        });
      });
    },

    saveProofDetail(scope, projectId, detail, options) {
      return serialize(async () => {
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== clearEpoch) {
          return null;
        }
        const cleanDetail = sanitizeDetailSnapshot(detail);
        if (!cleanDetail || cleanDetail.proof.projectId !== projectId.trim()) return null;
        const existing = await loadUnlocked(scope);
        if (!existing) return null;
        const target = existing.projects.find((p) => p.projectId === projectId.trim());
        if (!target) return null;
        const otherDetails = target.details.filter((d) => d.proof.id !== cleanDetail.proof.id);
        const updatedItems = target.items.some((it) => it.id === cleanDetail.proof.id)
          ? target.items.map((it) => (it.id === cleanDetail.proof.id ? cleanDetail.proof : it))
          : [cleanDetail.proof, ...target.items];
        const updatedProject: CachedProjectProofsSnapshot = {
          ...target,
          savedAt: target.savedAt,
          items: updatedItems.slice(0, MAX_CACHED_PROOFS_PER_PROJECT),
          details: [cleanDetail, ...otherDetails].slice(0, MAX_CACHED_DETAILS_PER_PROJECT),
        };
        const others = existing.projects.filter((p) => p.projectId !== target.projectId);
        return writeSnapshotUnlocked({
          serverUrl: scope.serverUrl,
          orgId: scope.orgId,
          orgSlug: scope.orgSlug,
          userId: scope.userId,
          savedAt: cleanDetail.savedAt,
          projects: [updatedProject, ...others],
        });
      });
    },

    removeProject(scope, projectId) {
      return serialize(async () => {
        const existing = await loadUnlocked(scope);
        if (!existing) return;
        const remaining = existing.projects.filter((p) => p.projectId !== projectId.trim());
        if (remaining.length === existing.projects.length) return;
        if (remaining.length === 0) {
          clearEpoch += 1;
          await clearUnlocked();
          return;
        }
        const { v: _v, ...withoutVersion } = existing;
        await writeSnapshotUnlocked({
          ...withoutVersion,
          projects: remaining,
        });
      });
    },

    removeProofDetail(scope, projectId, proofId, options) {
      return serialize(async () => {
        const cleanProjectId = projectId.trim();
        const cleanProofId = proofId.trim();
        if (!cleanProjectId || !cleanProofId) return;
        const existing = await loadUnlocked(scope);
        if (!existing) return;
        const target = existing.projects.find((p) => p.projectId === cleanProjectId);
        if (!target) return;
        const nextDetails = target.details.filter((d) => d.proof.id !== cleanProofId);
        const nextItems = options?.removeFromItems
          ? target.items.filter((it) => it.id !== cleanProofId)
          : target.items;
        if (
          nextDetails.length === target.details.length &&
          nextItems.length === target.items.length
        ) {
          return;
        }
        const updatedProject: CachedProjectProofsSnapshot = {
          ...target,
          items: nextItems,
          details: nextDetails,
        };
        const others = existing.projects.filter((p) => p.projectId !== cleanProjectId);
        const { v: _v, ...withoutVersion } = existing;
        await writeSnapshotUnlocked({
          ...withoutVersion,
          projects: [updatedProject, ...others],
        });
      });
    },

    clearScope(scope) {
      return serialize(async () => {
        const serverUrl = scope.serverUrl.trim();
        const orgId = scope.orgId.trim();
        const orgSlug = scope.orgSlug.trim();
        const userId = scope.userId.trim();
        const meta = await readMeta();
        const verified = await readVerifiedOrg();
        const metaMatches =
          meta !== null &&
          meta.serverUrl === serverUrl &&
          meta.orgId === orgId &&
          meta.orgSlug === orgSlug &&
          meta.userId === userId;
        const verifiedMatches =
          verified !== null &&
          verified.serverUrl === serverUrl &&
          verified.orgId === orgId &&
          verified.orgSlug === orgSlug &&
          verified.userId === userId;
        if (metaMatches || verifiedMatches) {
          clearEpoch += 1;
          await clearUnlocked();
        }
      });
    },

    clear() {
      clearEpoch += 1;
      return serialize(() => clearUnlocked());
    },
  };
}

export interface ProofsSessionSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

/**
 * Registers a session lifecycle guard so signing out or switching org/user/server immediately wipes
 * the encrypted Proofs cache without relying solely on React component mount order.
 */
export function bindProofsCacheSessionWipe(
  sessionSource: ProofsSessionSource,
  cache: Pick<TeamworkProofsCache, 'clear'>,
  onClear?: () => void,
): () => void {
  const initial = sessionSource.state();
  let prevServerUrl: string | null = initial.status === 'active' ? initial.serverUrl : null;
  let prevOrgSlug: string | null = initial.status === 'active' ? initial.orgSlug : null;
  let prevUserId: string | null = initial.status === 'active' ? sessionSource.boundUserId() : null;
  let lastStatus = initial.status;

  const triggerClear = () => {
    onClear?.();
    void cache.clear().catch(() => undefined);
  };

  return sessionSource.subscribe(() => {
    const nextState = sessionSource.state();
    if (nextState.status === 'signed-out') {
      prevServerUrl = null;
      prevOrgSlug = null;
      prevUserId = null;
      if (lastStatus !== 'signed-out') {
        triggerClear();
      }
      lastStatus = nextState.status;
      return;
    }

    if (nextState.status === 'active') {
      const nextServerUrl = nextState.serverUrl;
      const nextOrgSlug = nextState.orgSlug;
      const nextUserId = sessionSource.boundUserId();

      const serverChanged = prevServerUrl !== null && nextServerUrl !== prevServerUrl;
      const orgChanged =
        prevOrgSlug !== null && nextOrgSlug !== null && nextOrgSlug !== prevOrgSlug;
      const userChanged =
        prevUserId !== null && nextUserId !== null && nextUserId !== prevUserId;

      if (serverChanged || orgChanged || userChanged) {
        triggerClear();
        prevServerUrl = nextServerUrl;
        prevOrgSlug = nextOrgSlug;
        prevUserId = nextUserId;
      } else {
        if (nextServerUrl) prevServerUrl = nextServerUrl;
        if (nextOrgSlug !== null) prevOrgSlug = nextOrgSlug;
        if (nextUserId !== null) prevUserId = nextUserId;
      }
    }
    lastStatus = nextState.status;
  });
}
