// SPDX-License-Identifier: AGPL-3.0-only
// Client-side fetch, URL safety, 5-level tree, and Vietnamese diacritic-folded search helpers
// for Public Read-Only Multi-Page Notebook Wiki Share Links (Wave 34D Slice 2, Refs #10692).
// Tokens travel strictly in the x-ludy-wiki-token header (never URL query parameters) with
// Referrer-Policy: no-referrer, HttpOnly ws1. cookie credentials, and signed session header fallback.
import {
  NOTEBOOK_SHARE_EMAILS_MAX,
  NOTEBOOK_SHARE_MAX_DEPTH,
  NOTEBOOK_SHARE_OTP_CODE_PATTERN,
  NOTEBOOK_SHARE_PAGE_PREFIX,
  NOTEBOOK_SHARE_SESSION_HEADER,
  NOTEBOOK_SHARE_TOKEN_HEADER,
  NOTEBOOK_SHARE_TOKEN_PATTERN,
  zNotebookShareAllowedEmails,
  zNotebookShareEmail,
  zNotebookShareOtpRequestResult,
  zNotebookShareOtpVerifyResult,
  zNotebookSharePublicView,
  type NotebookSharePublicView,
} from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { apiErrorFromResponse } from './errors.ts';
import { normalizeWikiTitle } from './notes.ts';

const memoryWikiShareSessions = new Map<string, string>();
const WIKI_SHARE_SESSION_STORAGE_PREFIX = 'ludy.wiki_share.session.v1:';

function wikiShareSessionStorageKey(token: string): string {
  return `${WIKI_SHARE_SESSION_STORAGE_PREFIX}${token.trim()}`;
}

function loadWikiShareSessionToken(token: string): string | null {
  const key = wikiShareSessionStorageKey(token);
  const mem = memoryWikiShareSessions.get(key);
  if (mem) return mem;
  if (typeof window === 'undefined') return null;
  try {
    const stored = window.sessionStorage?.getItem(key);
    if (stored) {
      memoryWikiShareSessions.set(key, stored);
      return stored;
    }
  } catch {
    // Ignore storage restriction inside strict third-party contexts.
  }
  return null;
}

function rememberWikiShareSessionToken(token: string, sessionToken: string): void {
  const key = wikiShareSessionStorageKey(token);
  memoryWikiShareSessions.set(key, sessionToken);
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.setItem(key, sessionToken);
  } catch {
    // Ignore storage restriction; in-memory token remains active.
  }
}

function forgetWikiShareSessionToken(token: string): void {
  const key = wikiShareSessionStorageKey(token);
  memoryWikiShareSessions.delete(key);
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.removeItem(key);
  } catch {
    // Ignore storage restriction.
  }
}

export type PublicWikiShareLoadResult =
  | { kind: 'ok'; view: NotebookSharePublicView }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' };

export type PublicWikiShareOtpRequestResult =
  | { kind: 'sent' }
  | { kind: 'invalidLink' }
  | { kind: 'rateLimited' }
  | { kind: 'validationError'; code?: string | undefined; message: string };

export type PublicWikiShareOtpVerifyResult =
  | { kind: 'verified' }
  | { kind: 'invalidLink' }
  | { kind: 'rateLimited' }
  | { kind: 'invalidCode' }
  | { kind: 'validationError'; code?: string | undefined; message: string };

async function readErrorField(res: Response): Promise<{ code?: string | undefined; message?: string | undefined }> {
  const json: unknown = await res.json().catch(() => null);
  if (!json || typeof json !== 'object') return {};
  const obj = json as Record<string, unknown>;
  return {
    ...(typeof obj.code === 'string' ? { code: obj.code } : {}),
    ...(typeof obj.message === 'string' ? { message: obj.message } : {}),
  };
}

function buildWikiShareHeaders(token: string, includeSession: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    [NOTEBOOK_SHARE_TOKEN_HEADER]: token,
  };
  if (includeSession) {
    const sessionToken = loadWikiShareSessionToken(token);
    if (sessionToken) {
      headers[NOTEBOOK_SHARE_SESSION_HEADER] = sessionToken;
    }
  }
  return headers;
}

/** Builds the canonical fragment-based public wiki URL (/-/wiki#<token>) so tokens never hit server logs. */
export function buildPublicWikiShareUrl(origin: string, token: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return `${cleanOrigin}${NOTEBOOK_SHARE_PAGE_PREFIX}#${token}`;
}

/** Validates that a relative public wiki URL stays strictly under /-/wiki/ or /-/wiki# with no path traversal or internal links. */
export function isSafePublicWikiUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.includes('..') || trimmed.includes('//') || trimmed.includes('\\') || trimmed.includes('?')) {
    return false;
  }
  if (trimmed.startsWith(`${NOTEBOOK_SHARE_PAGE_PREFIX}/`)) {
    const token = trimmed.slice(NOTEBOOK_SHARE_PAGE_PREFIX.length + 1);
    return NOTEBOOK_SHARE_TOKEN_PATTERN.test(token);
  }
  if (trimmed.startsWith(`${NOTEBOOK_SHARE_PAGE_PREFIX}#`)) {
    const token = trimmed.slice(NOTEBOOK_SHARE_PAGE_PREFIX.length + 1);
    return NOTEBOOK_SHARE_TOKEN_PATTERN.test(token);
  }
  return false;
}

export function wikiShareTokenOfHash(hash: string): string | null {
  const raw = hash.startsWith('#') ? hash.slice(1).trim() : hash.trim();
  return NOTEBOOK_SHARE_TOKEN_PATTERN.test(raw) ? raw : null;
}

export function subscribeToWikiShareHash(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('hashchange', onStoreChange);
  return () => window.removeEventListener('hashchange', onStoreChange);
}

export function parseWikiShareAllowedEmailsInput(
  raw: string,
): { ok: true; emails: string[] | null } | { ok: false; reason: 'invalid' | 'tooMany' } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, emails: null };
  const parts = trimmed
    .split(/[\s,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const deduped = [...new Set(parts)];
  if (deduped.length > NOTEBOOK_SHARE_EMAILS_MAX) {
    return { ok: false, reason: 'tooMany' };
  }
  const parsed = zNotebookShareAllowedEmails.safeParse(deduped);
  if (!parsed.success) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true, emails: parsed.data.length > 0 ? parsed.data : null };
}

export async function loadPublicWikiShareView(
  rawToken: string,
  doFetch: typeof fetch = fetch,
): Promise<PublicWikiShareLoadResult> {
  const token = rawToken.trim();
  if (!NOTEBOOK_SHARE_TOKEN_PATTERN.test(token)) {
    return { kind: 'invalid' };
  }
  const res = await doFetch(apiUrl('/api/notes/wiki/view'), {
    method: 'POST',
    headers: buildWikiShareHeaders(token, true),
    body: JSON.stringify({}),
    credentials: 'same-origin',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) {
    forgetWikiShareSessionToken(token);
    return { kind: 'invalid' };
  }
  if (res.status === 401) {
    forgetWikiShareSessionToken(token);
  }
  if (res.status === 429) return { kind: 'rateLimited' };
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zNotebookSharePublicView.safeParse(json);
  if (!parsed.success) return { kind: 'invalid' };
  if (parsed.data.requiresEmailOtp) {
    forgetWikiShareSessionToken(token);
  }
  return { kind: 'ok', view: parsed.data };
}

export async function requestPublicWikiShareOtp(
  rawToken: string,
  rawEmail: string,
  doFetch: typeof fetch = fetch,
): Promise<PublicWikiShareOtpRequestResult> {
  const token = rawToken.trim();
  if (!NOTEBOOK_SHARE_TOKEN_PATTERN.test(token)) return { kind: 'invalidLink' };
  const email = zNotebookShareEmail.safeParse(typeof rawEmail === 'string' ? rawEmail.trim() : rawEmail);
  if (!email.success) {
    return { kind: 'validationError', message: email.error.issues[0]?.message ?? 'Email không hợp lệ' };
  }
  const res = await doFetch(apiUrl('/api/notes/wiki/otp/request'), {
    method: 'POST',
    headers: buildWikiShareHeaders(token, false),
    body: JSON.stringify({ email: email.data }),
    credentials: 'same-origin',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return { kind: 'invalidLink' };
  if (res.status === 429) return { kind: 'rateLimited' };
  if (res.status === 400 || res.status === 422) {
    const err = await readErrorField(res);
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Email không hợp lệ',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zNotebookShareOtpRequestResult.safeParse(json);
  return parsed.success ? { kind: 'sent' } : { kind: 'invalidLink' };
}

export async function verifyPublicWikiShareOtp(
  rawToken: string,
  rawEmail: string,
  rawCode: string,
  doFetch: typeof fetch = fetch,
): Promise<PublicWikiShareOtpVerifyResult> {
  const token = rawToken.trim();
  if (!NOTEBOOK_SHARE_TOKEN_PATTERN.test(token)) return { kind: 'invalidLink' };
  const email = zNotebookShareEmail.safeParse(typeof rawEmail === 'string' ? rawEmail.trim() : rawEmail);
  if (!email.success) {
    return { kind: 'validationError', message: email.error.issues[0]?.message ?? 'Email không hợp lệ' };
  }
  const code = rawCode.trim();
  if (!NOTEBOOK_SHARE_OTP_CODE_PATTERN.test(code)) {
    return { kind: 'validationError', message: 'Mã xác thực gồm đúng 6 chữ số' };
  }
  const res = await doFetch(apiUrl('/api/notes/wiki/otp/verify'), {
    method: 'POST',
    headers: buildWikiShareHeaders(token, false),
    body: JSON.stringify({ email: email.data, code }),
    credentials: 'same-origin',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return { kind: 'invalidLink' };
  if (res.status === 429) return { kind: 'rateLimited' };
  if (res.status === 401) return { kind: 'invalidCode' };
  if (res.status === 400 || res.status === 422) {
    const err = await readErrorField(res);
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Mã xác thực không hợp lệ',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zNotebookShareOtpVerifyResult.safeParse(json);
  if (!parsed.success) return { kind: 'invalidCode' };
  rememberWikiShareSessionToken(token, parsed.data.sessionToken);
  return { kind: 'verified' };
}

export interface WikiPageLike {
  id: string;
  parentNoteId: string | null;
  depth: number;
  title: string;
  body: string;
  tags: string[];
  updatedAt: string;
}

export interface WikiTreeNode<T extends WikiPageLike = WikiPageLike> {
  page: T;
  children: WikiTreeNode<T>[];
  effectiveDepth: number;
}

/** Builds a bounded 5-level page tree and DFS pre-order list for sidebar and prev/next navigation. */
export function buildWikiPageTree<T extends WikiPageLike>(pages: readonly T[]): {
  roots: WikiTreeNode<T>[];
  flatOrder: T[];
  byId: Map<string, T>;
  ancestorsById: Map<string, T[]>;
} {
  const byId = new Map<string, T>();
  for (const page of pages) {
    byId.set(page.id, page);
  }

  const childrenByParent = new Map<string | null, T[]>();
  for (const page of pages) {
    const parentId = page.parentNoteId && byId.has(page.parentNoteId) && page.parentNoteId !== page.id
      ? page.parentNoteId
      : null;
    const list = childrenByParent.get(parentId) ?? [];
    list.push(page);
    childrenByParent.set(parentId, list);
  }

  const visited = new Set<string>();
  const flatOrder: T[] = [];
  const ancestorsById = new Map<string, T[]>();

  const buildNode = (page: T, level: number, ancestors: T[]): WikiTreeNode<T> => {
    visited.add(page.id);
    const clampedLevel = Math.min(level, NOTEBOOK_SHARE_MAX_DEPTH - 1);
    flatOrder.push(page);
    ancestorsById.set(page.id, ancestors);
    const nextAncestors = [...ancestors, page];
    const kids = (childrenByParent.get(page.id) ?? [])
      .filter((child) => !visited.has(child.id))
      .map((child) => buildNode(child, clampedLevel + 1, nextAncestors));
    return {
      page,
      children: kids,
      effectiveDepth: clampedLevel,
    };
  };

  const roots: WikiTreeNode<T>[] = [];
  for (const rootPage of childrenByParent.get(null) ?? []) {
    if (!visited.has(rootPage.id)) {
      roots.push(buildNode(rootPage, 0, []));
    }
  }
  // Defensive fallback for cyclic parent references so no page is dropped.
  for (const page of pages) {
    if (!visited.has(page.id)) {
      roots.push(buildNode(page, 0, []));
    }
  }

  return { roots, flatOrder, byId, ancestorsById };
}

/** Folds Vietnamese diacritics (including d-bar) and case for client-side wiki search. */
export function foldVietnameseText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export interface WikiSearchMatch<T extends WikiPageLike = WikiPageLike> {
  page: T;
  snippet: string;
}

function extractPlainSnippet(body: string, queryFolded: string): string {
  const cleaned = body.replace(/\r\n?/g, '\n').replace(/[#>*`[\]_~]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (!queryFolded) return cleaned.slice(0, 140);
  const folded = foldVietnameseText(cleaned);
  const idx = folded.indexOf(queryFolded);
  if (idx < 0) return cleaned.slice(0, 140);
  const start = Math.max(0, idx - 40);
  const end = Math.min(cleaned.length, idx + queryFolded.length + 80);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < cleaned.length ? '...' : '';
  return `${prefix}${cleaned.slice(start, end).trim()}${suffix}`;
}

/** Searches loaded wiki pages using Vietnamese diacritic-folded matching across title, tags, and body. */
export function searchWikiPages<T extends WikiPageLike>(
  pages: readonly T[],
  rawQuery: string,
): WikiSearchMatch<T>[] {
  const foldedQuery = foldVietnameseText(rawQuery);
  if (!foldedQuery) return [];
  const terms = foldedQuery.split(' ').filter(Boolean);
  const matches: Array<{ page: T; snippet: string; rank: number }> = [];

  for (const page of pages) {
    const titleFolded = foldVietnameseText(page.title);
    const tagsFolded = foldVietnameseText(page.tags.join(' '));
    const bodyFolded = foldVietnameseText(page.body);
    const combined = `${titleFolded} ${tagsFolded} ${bodyFolded}`;
    if (!terms.every((term) => combined.includes(term))) continue;
    const titleHits = terms.every((term) => titleFolded.includes(term));
    const tagHits = terms.every((term) => tagsFolded.includes(term));
    const rank = titleHits ? 0 : tagHits ? 1 : 2;
    matches.push({
      page,
      snippet: extractPlainSnippet(page.body, terms[0] ?? foldedQuery),
      rank,
    });
  }

  matches.sort((a, b) => a.rank - b.rank);
  return matches.map(({ page, snippet }) => ({ page, snippet }));
}

export function resolveWikiPageNeighbors<T extends { id: string }>(
  flatOrder: readonly T[],
  activeId: string | null,
): { prev: T | null; next: T | null } {
  if (!activeId || flatOrder.length === 0) return { prev: null, next: null };
  const idx = flatOrder.findIndex((p) => p.id === activeId);
  if (idx < 0) return { prev: null, next: null };
  return {
    prev: idx > 0 ? (flatOrder[idx - 1] ?? null) : null,
    next: idx + 1 < flatOrder.length ? (flatOrder[idx + 1] ?? null) : null,
  };
}

/**
 * Resolves [[title]] / [[title|id]] links within a public wiki or portal guide:
 * 1) Exact page ID when present,
 * 2) Accent-preserving normalized title (matching Notes' normalizeWikiTitle),
 * 3) Unambiguous diacritic-folded fallback only when a single page matches.
 */
export function createPublicWikiLinkPageLookup<T extends Pick<WikiPageLike, 'id' | 'title'>>(
  flatOrder: readonly T[],
  byId: ReadonlyMap<string, T>,
): (target: { noteId?: string | null | undefined; title: string }) => T | undefined {
  const byExactTitle = new Map<string, T>();
  const byFoldedTitle = new Map<string, T | null>();
  for (const page of flatOrder) {
    const exact = normalizeWikiTitle(page.title.normalize('NFC'));
    if (exact && !byExactTitle.has(exact)) {
      byExactTitle.set(exact, page);
    }
    const folded = foldVietnameseText(page.title);
    if (folded) {
      if (!byFoldedTitle.has(folded)) {
        byFoldedTitle.set(folded, page);
      } else {
        byFoldedTitle.set(folded, null);
      }
    }
  }
  return (target) => {
    if (target.noteId) {
      const exactById = byId.get(target.noteId);
      if (exactById) return exactById;
    }
    const exactKey = normalizeWikiTitle(target.title.normalize('NFC'));
    if (exactKey) {
      const exactMatch = byExactTitle.get(exactKey);
      if (exactMatch) return exactMatch;
    }
    const foldedKey = foldVietnameseText(target.title);
    if (!foldedKey) return undefined;
    return byFoldedTitle.get(foldedKey) ?? undefined;
  };
}
