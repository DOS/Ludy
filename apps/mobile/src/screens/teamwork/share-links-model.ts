// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, strict ADR-0062 URL/origin validation, permission guards, and RPC wrappers
// for 1-Tap Client Portal & Org Wiki/SOP Native Share (Wave 35C Slice 3, Refs #10841).
// Capability tokens are validated in memory only and must never be written to persistent storage or logs.

import type { LudyClient } from '@ludy/client';
import {
  normalizeServerUrl,
  resolveWebAppOrigin,
  serverAllowed,
  type ServerPolicy,
} from '../../config.ts';
import {
  createIdempotencyKey,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import { isValidUuid, type OrgRole } from '../conversations/model.ts';
import {
  classifyTeamworkError,
  type TeamworkActionOutcome,
  type TeamworkErrorKind,
} from './model.ts';
import type { CachedSopListItem } from './sop-cache.ts';

export const SHARE_CAPABILITY_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const PORTAL_SHARE_PAGE_PATH = '/-/portal';
export const NOTE_SHARE_PAGE_PATH = '/-/note';
export const WIKI_SHARE_PAGE_PATH = '/-/wiki';
export const DEFAULT_PORTAL_EXPIRY_DAYS = 30;
export const DEFAULT_NOTE_SHARE_EXPIRY_DAYS = 30;
export const MAX_PORTAL_LINK_LABEL_LEN = 120;

export type PortalLinkListResult = Awaited<
  ReturnType<LudyClient['projects']['portal']['linkList']>
>;
export type PortalLinkItem = PortalLinkListResult['links'][number];
export type PortalLinkCreatedResult = Awaited<
  ReturnType<LudyClient['projects']['portal']['linkCreate']>
>;
export type PortalLinkRevokedResult = Awaited<
  ReturnType<LudyClient['projects']['portal']['linkRevoke']>
>;
export type NoteShareLinkItem = Awaited<
  ReturnType<LudyClient['notes']['shareLinks']['list']>
>[number];
export type NoteShareLinkCreatedResult = Awaited<
  ReturnType<LudyClient['notes']['shareLinks']['create']>
>;
export type NoteShareLinkRevokedResult = Awaited<
  ReturnType<LudyClient['notes']['shareLinks']['revoke']>
>;
export type WikiShareLinkItem = Awaited<
  ReturnType<LudyClient['notes']['wikiLinks']['list']>
>[number];
export type WikiShareLinkCreatedResult = Awaited<
  ReturnType<LudyClient['notes']['wikiLinks']['create']>
>;
export type WikiShareLinkRevokedResult = Awaited<
  ReturnType<LudyClient['notes']['wikiLinks']['revoke']>
>;

export type EphemeralShareLinkKind = 'portal' | 'note' | 'wiki';

/**
 * In-memory-only representation of a newly created or rotated capability URL (ADR-0062).
 * Never serialize this object into secureKeyValue, query cache, or logs.
 */
export interface EphemeralShareLink {
  kind: EphemeralShareLinkKind;
  linkId: string;
  url: string;
  title: string;
  expiresAt: string | null;
}

export interface PortalShareClient {
  projects: {
    portal: Pick<
      LudyClient['projects']['portal'],
      'linkList' | 'linkCreate' | 'linkRotate' | 'linkRevoke'
    >;
  };
}

export interface DocShareClient {
  notes: {
    shareLinks: Pick<LudyClient['notes']['shareLinks'], 'list' | 'create' | 'revoke'>;
    wikiLinks?: Pick<LudyClient['notes']['wikiLinks'], 'list' | 'create' | 'revoke'> | undefined;
    notebooks?: Pick<LudyClient['notes']['notebooks'], 'list'> | undefined;
  };
}

export interface OrgDocShareLinksData {
  noteLinks: NoteShareLinkItem[];
  wikiLinks: WikiShareLinkItem[];
  wikiSupported: boolean;
  wikiCanManage: boolean;
}

export function resolveValidatedShareWebOrigin(
  serverUrl: string,
  options?: { policy?: ServerPolicy; explicitAppUrl?: string | null },
): string | null {
  const apiOrigin = normalizeServerUrl(serverUrl);
  if (!apiOrigin) return null;
  if (options?.policy && !serverAllowed(options.policy, apiOrigin)) return null;
  const webOrigin = resolveWebAppOrigin(apiOrigin, options?.explicitAppUrl);
  if (!webOrigin) return null;
  return webOrigin;
}

function buildCapabilityFragmentUrl(params: {
  serverUrl: string;
  expectedPath: string;
  rawPath?: string | null | undefined;
  rawToken?: string | null | undefined;
  policy?: ServerPolicy | undefined;
  explicitAppUrl?: string | null | undefined;
}): string | null {
  const webOrigin = resolveValidatedShareWebOrigin(params.serverUrl, {
    ...(params.policy !== undefined ? { policy: params.policy } : {}),
    ...(params.explicitAppUrl !== undefined ? { explicitAppUrl: params.explicitAppUrl } : {}),
  });
  if (!webOrigin) return null;

  let pathToken: string | null = null;
  if (typeof params.rawPath === 'string') {
    const trimmed = params.rawPath.trim();
    const expectedPrefix = `${params.expectedPath}#`;
    if (!trimmed.startsWith(expectedPrefix)) return null;
    const candidate = trimmed.slice(expectedPrefix.length);
    if (!SHARE_CAPABILITY_TOKEN_PATTERN.test(candidate)) return null;
    pathToken = candidate;
  }

  let explicitToken: string | null = null;
  if (typeof params.rawToken === 'string') {
    const candidate = params.rawToken.trim();
    if (!SHARE_CAPABILITY_TOKEN_PATTERN.test(candidate)) return null;
    explicitToken = candidate;
  }

  if (pathToken && explicitToken && pathToken !== explicitToken) return null;
  const resolvedToken = pathToken ?? explicitToken;
  if (!resolvedToken) return null;

  const candidateUrl = `${webOrigin}${params.expectedPath}#${resolvedToken}`;
  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return null;
  }
  if (parsed.origin !== webOrigin) return null;
  if (parsed.pathname !== params.expectedPath) return null;
  if (parsed.search !== '' || parsed.hash !== `#${resolvedToken}`) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  return parsed.toString();
}

/**
 * Strictly validates and constructs a client portal capability URL (`/-/portal#<token>`).
 * Keeps the raw 256-bit token in the URL fragment only and enforces SERVER_POLICY origin checks.
 */
export function buildPortalShareUrl(
  serverUrl: string,
  target: { portalPath?: string | null | undefined; token?: string | null | undefined },
  options?: { policy?: ServerPolicy; explicitAppUrl?: string | null },
): string | null {
  return buildCapabilityFragmentUrl({
    serverUrl,
    expectedPath: PORTAL_SHARE_PAGE_PATH,
    rawPath: target.portalPath,
    rawToken: target.token,
    policy: options?.policy,
    explicitAppUrl: options?.explicitAppUrl,
  });
}

/**
 * Strictly validates and constructs a public read-only Org Note/SOP link (`/-/note#<token>`).
 */
export function buildNoteShareUrl(
  serverUrl: string,
  token: string | null | undefined,
  options?: { policy?: ServerPolicy; explicitAppUrl?: string | null },
): string | null {
  return buildCapabilityFragmentUrl({
    serverUrl,
    expectedPath: NOTE_SHARE_PAGE_PATH,
    rawToken: token,
    policy: options?.policy,
    explicitAppUrl: options?.explicitAppUrl,
  });
}

/**
 * Strictly validates and constructs a public read-only Multi-Page Wiki link (`/-/wiki#<token>`).
 */
export function buildWikiShareUrl(
  serverUrl: string,
  token: string | null | undefined,
  options?: { policy?: ServerPolicy; explicitAppUrl?: string | null },
): string | null {
  return buildCapabilityFragmentUrl({
    serverUrl,
    expectedPath: WIKI_SHARE_PAGE_PATH,
    rawToken: token,
    policy: options?.policy,
    explicitAppUrl: options?.explicitAppUrl,
  });
}

export function canSharePortalLink(params: {
  canManage: boolean | null | undefined;
  role: OrgRole;
}): boolean {
  return params.role !== 'viewer' && params.canManage === true;
}

/**
 * Public share links are strictly allowed only for shared org documents (`visibility === 'org'`).
 * Private notes (`visibility === 'private'`) can never be shared externally.
 */
export function canShareOrgDoc(params: {
  doc: Pick<CachedSopListItem, 'visibility' | 'mine'> | null | undefined;
  role: OrgRole;
  canManage?: boolean | undefined;
}): boolean {
  const { doc, role, canManage } = params;
  if (!doc || doc.visibility !== 'org') return false;
  if (role === 'viewer') return false;
  if (canManage === true) return true;
  if (role === 'owner' || role === 'admin') return true;
  return doc.mine === true;
}

export function canShareOrgWiki(params: {
  doc: Pick<CachedSopListItem, 'visibility' | 'mine' | 'notebookId'> | null | undefined;
  role: OrgRole;
  canManage?: boolean | undefined;
  notebookMine?: boolean | undefined;
}): boolean {
  const { doc, role, canManage, notebookMine } = params;
  if (!doc || doc.visibility !== 'org') return false;
  if (role === 'viewer') return false;
  if (!isValidUuid(doc.notebookId)) return false;
  if (canManage === true) return true;
  if (role === 'owner' || role === 'admin') return true;
  return notebookMine === true;
}

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      out += ' ';
    } else {
      out += value[i];
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function defaultPortalLinkLabel(projectName: string, locale: Locale): string {
  const cleaned = stripControlChars(projectName);
  if (cleaned.length === 0) {
    return locale === 'en' ? 'Client Portal' : 'Cổng khách hàng';
  }
  if (cleaned.length <= MAX_PORTAL_LINK_LABEL_LEN) return cleaned;
  let end = MAX_PORTAL_LINK_LABEL_LEN;
  const code = cleaned.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return cleaned.slice(0, end).trim() || (locale === 'en' ? 'Client Portal' : 'Cổng khách hàng');
}

export function deriveShareLinkState(link: {
  active?: boolean;
  revokedAt: string | null;
  expiresAt: string | null;
  state?: 'live' | 'expired' | 'revoked';
}, nowMs = Date.now()): 'live' | 'expired' | 'revoked' {
  if (link.state) return link.state;
  if (link.revokedAt) return 'revoked';
  if (link.expiresAt) {
    const expMs = Date.parse(link.expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) return 'expired';
  }
  if (link.active === false) return 'expired';
  return 'live';
}

function readNestedCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const data = (error as { data?: unknown }).data;
  if (data && typeof data === 'object' && typeof (data as { code?: unknown }).code === 'string') {
    return (data as { code: string }).code;
  }
  return null;
}

function normalizeShareRpcError(
  error: unknown,
  onKernelError?: (err: unknown) => void,
): { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null } {
  const rawKind = classifyTeamworkError(error);
  const { code, status, message } = readErrorCodeAndStatus(error);
  const resolvedCode = code ?? readNestedCode(error);
  let kind: TeamworkErrorKind = rawKind;

  if (rawKind === 'auth' || rawKind === 'mfa') {
    kind = rawKind;
  } else if (resolvedCode === 'MODULE_OFF' || resolvedCode === 'MODULE_DISABLED') {
    kind = 'module-disabled';
  } else if (
    resolvedCode === 'FORBIDDEN' ||
    resolvedCode === 'NOTE_SHARE_ORG_ONLY' ||
    resolvedCode === 'NOTEBOOK_SHARE_ORG_ONLY' ||
    status === 403
  ) {
    kind = 'forbidden';
  } else if (
    resolvedCode === 'PROJECT_NOT_FOUND' ||
    resolvedCode === 'NOTE_NOT_FOUND' ||
    resolvedCode === 'NOTEBOOK_NOT_FOUND' ||
    resolvedCode === 'PORTAL_LINK_NOT_FOUND' ||
    resolvedCode === 'NOT_FOUND' ||
    status === 404
  ) {
    kind = 'not-found';
  }

  if (kind === 'auth' || kind === 'mfa') {
    onKernelError?.(error);
  }
  return { ok: false, kind, code: resolvedCode, message: message || null };
}

export async function loadPortalLinksOnServer(params: {
  client: PortalShareClient;
  projectId: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<PortalLinkListResult>> {
  if (!isValidUuid(params.projectId)) {
    return { ok: false, kind: 'not-found', code: 'PROJECT_NOT_FOUND', message: null };
  }
  try {
    const value = await params.client.projects.portal.linkList({ projectId: params.projectId });
    return { ok: true, value };
  } catch (error) {
    return normalizeShareRpcError(error, params.onKernelError);
  }
}

export async function createPortalLinkOnServer(params: {
  client: PortalShareClient;
  projectId: string;
  label: string;
  expiresInDays?: number;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<PortalLinkCreatedResult>> {
  if (!isValidUuid(params.projectId)) {
    return { ok: false, kind: 'not-found', code: 'PROJECT_NOT_FOUND', message: null };
  }
  try {
    const value = await params.client.projects.portal.linkCreate({
      projectId: params.projectId,
      label: params.label,
      expiresInDays: params.expiresInDays ?? DEFAULT_PORTAL_EXPIRY_DAYS,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeShareRpcError(error, params.onKernelError);
  }
}

export async function rotatePortalLinkOnServer(params: {
  client: PortalShareClient;
  portalLinkId: string;
  expiresInDays?: number;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<PortalLinkCreatedResult>> {
  if (!isValidUuid(params.portalLinkId)) {
    return { ok: false, kind: 'not-found', code: 'PORTAL_LINK_NOT_FOUND', message: null };
  }
  try {
    const value = await params.client.projects.portal.linkRotate({
      portalLinkId: params.portalLinkId,
      expiresInDays: params.expiresInDays ?? DEFAULT_PORTAL_EXPIRY_DAYS,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeShareRpcError(error, params.onKernelError);
  }
}

export async function revokePortalLinkOnServer(params: {
  client: PortalShareClient;
  portalLinkId: string;
  crypto: RandomBytesPort;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<PortalLinkRevokedResult>> {
  if (!isValidUuid(params.portalLinkId)) {
    return { ok: false, kind: 'not-found', code: 'PORTAL_LINK_NOT_FOUND', message: null };
  }
  try {
    const value = await params.client.projects.portal.linkRevoke({
      portalLinkId: params.portalLinkId,
      idempotencyKey: createIdempotencyKey(params.crypto),
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeShareRpcError(error, params.onKernelError);
  }
}

export async function loadOrgDocShareLinksOnServer(params: {
  client: DocShareClient;
  doc: Pick<CachedSopListItem, 'id' | 'visibility' | 'notebookId'>;
  role?: OrgRole | undefined;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<OrgDocShareLinksData>> {
  // Hard defense-in-depth: never issue any share-link RPC for private notes.
  if (params.doc.visibility !== 'org') {
    return { ok: false, kind: 'forbidden', code: 'NOTE_SHARE_ORG_ONLY', message: null };
  }
  if (!isValidUuid(params.doc.id)) {
    return { ok: false, kind: 'not-found', code: 'NOTE_NOT_FOUND', message: null };
  }
  try {
    const noteLinks = await params.client.notes.shareLinks.list({ noteId: params.doc.id });
    let wikiLinks: WikiShareLinkItem[] = [];
    let wikiSupported = false;
    let wikiCanManage = false;

    if (isValidUuid(params.doc.notebookId) && params.client.notes.wikiLinks) {
      try {
        wikiLinks = await params.client.notes.wikiLinks.list({
          notebookId: params.doc.notebookId,
        });
        wikiSupported = true;
        const isOrgAdmin = params.role === 'owner' || params.role === 'admin';
        if (isOrgAdmin) {
          wikiCanManage = true;
        } else if (params.role !== 'viewer' && params.client.notes.notebooks) {
          try {
            const nbRes = await params.client.notes.notebooks.list({});
            const matched = nbRes.notebooks.find((nb) => nb.id === params.doc.notebookId);
            wikiCanManage = Boolean(matched && matched.visibility === 'org' && matched.mine);
          } catch (nbErr) {
            const normalizedNb = normalizeShareRpcError(nbErr, params.onKernelError);
            if (normalizedNb.kind === 'auth' || normalizedNb.kind === 'mfa') {
              return normalizedNb;
            }
            wikiCanManage = false;
          }
        }
      } catch (wikiErr) {
        const normalized = normalizeShareRpcError(wikiErr, params.onKernelError);
        if (normalized.kind === 'auth' || normalized.kind === 'mfa') {
          return normalized;
        }
        // If parent notebook is private or inaccessible, keep page sharing working cleanly.
        wikiSupported = false;
        wikiCanManage = false;
      }
    }

    return { ok: true, value: { noteLinks, wikiLinks, wikiSupported, wikiCanManage } };
  } catch (error) {
    return normalizeShareRpcError(error, params.onKernelError);
  }
}

export async function createNoteShareLinkOnServer(params: {
  client: DocShareClient;
  doc: Pick<CachedSopListItem, 'id' | 'visibility'>;
  expiresInDays?: number;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<NoteShareLinkCreatedResult>> {
  if (params.doc.visibility !== 'org') {
    return { ok: false, kind: 'forbidden', code: 'NOTE_SHARE_ORG_ONLY', message: null };
  }
  if (!isValidUuid(params.doc.id)) {
    return { ok: false, kind: 'not-found', code: 'NOTE_NOT_FOUND', message: null };
  }
  try {
    const value = await params.client.notes.shareLinks.create({
      noteId: params.doc.id,
      expiresInDays: params.expiresInDays ?? DEFAULT_NOTE_SHARE_EXPIRY_DAYS,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeShareRpcError(error, params.onKernelError);
  }
}

export async function revokeNoteShareLinkOnServer(params: {
  client: DocShareClient;
  shareLinkId: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<NoteShareLinkRevokedResult>> {
  if (!isValidUuid(params.shareLinkId)) {
    return { ok: false, kind: 'not-found', code: 'NOT_FOUND', message: null };
  }
  try {
    const value = await params.client.notes.shareLinks.revoke({
      shareLinkId: params.shareLinkId,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeShareRpcError(error, params.onKernelError);
  }
}

export async function createWikiShareLinkOnServer(params: {
  client: DocShareClient;
  doc: Pick<CachedSopListItem, 'id' | 'visibility' | 'notebookId'>;
  expiresInDays?: number;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<WikiShareLinkCreatedResult>> {
  if (params.doc.visibility !== 'org') {
    return { ok: false, kind: 'forbidden', code: 'NOTEBOOK_SHARE_ORG_ONLY', message: null };
  }
  if (!isValidUuid(params.doc.notebookId) || !params.client.notes.wikiLinks) {
    return { ok: false, kind: 'not-found', code: 'NOTEBOOK_NOT_FOUND', message: null };
  }
  try {
    const value = await params.client.notes.wikiLinks.create({
      notebookId: params.doc.notebookId,
      expiresInDays: params.expiresInDays ?? DEFAULT_NOTE_SHARE_EXPIRY_DAYS,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeShareRpcError(error, params.onKernelError);
  }
}

export async function revokeWikiShareLinkOnServer(params: {
  client: DocShareClient;
  shareLinkId: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<WikiShareLinkRevokedResult>> {
  if (!isValidUuid(params.shareLinkId) || !params.client.notes.wikiLinks) {
    return { ok: false, kind: 'not-found', code: 'NOT_FOUND', message: null };
  }
  try {
    const value = await params.client.notes.wikiLinks.revoke({
      shareLinkId: params.shareLinkId,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeShareRpcError(error, params.onKernelError);
  }
}
