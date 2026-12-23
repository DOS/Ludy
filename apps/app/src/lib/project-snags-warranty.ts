// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for Projects Snag/Punch List & Post-Handover Warranty UI (Wave 37C Slice 2, #11968).
import {
  PROJECT_PORTAL_PAGE_PREFIX,
  PROJECT_PORTAL_TOKEN_PATTERN,
  vietnamToday,
  type ProjectSnagCoverageVerdict,
  type ProjectSnagItem,
  type ProjectSnagSeverity,
  type ProjectSnagStatus,
  type ProjectWarrantyRetentionStatus,
  type ProjectWarrantyStatus,
} from '@ludy/kernel-contract';
import { QR_MAX_UTF8_BYTES } from './qr-svg.ts';

export const WARRANTY_EXPIRING_SOON_DAYS = 30;

export type WarrantyDisplayState = 'active' | 'expiring_soon' | 'expired' | 'closed' | 'voided';

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

function parseIsoDayUtcMs(iso: string): number | null {
  const match = ISO_DATE_RE.exec(iso.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = Date.UTC(year, month - 1, day);
  const check = new Date(dt);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return dt;
}

/**
 * Computes warranty display status and signed day countdown relative to Vietnam local today.
 * - `voided` / `closed` stay verbatim with null countdown.
 * - `expired` or `warrantyEndOn < todayIso` yields `expired` with negative daysRemaining.
 * - `0 <= daysRemaining <= 30` yields `expiring_soon`.
 * - `daysRemaining > 30` yields `active`.
 */
export function deriveWarrantyDisplayState(
  warranty: { status: ProjectWarrantyStatus; warrantyEndOn: string },
  todayIso: string = vietnamToday(),
): { state: WarrantyDisplayState; daysRemaining: number | null } {
  if (warranty.status === 'voided') {
    return { state: 'voided', daysRemaining: null };
  }
  if (warranty.status === 'closed') {
    return { state: 'closed', daysRemaining: null };
  }
  const endMs = parseIsoDayUtcMs(warranty.warrantyEndOn);
  const todayMs = parseIsoDayUtcMs(todayIso);
  if (endMs === null || todayMs === null) {
    return {
      state: warranty.status === 'expired' ? 'expired' : 'active',
      daysRemaining: null,
    };
  }
  const diffDays = Math.round((endMs - todayMs) / MS_PER_DAY);
  if (warranty.status === 'expired' || diffDays < 0) {
    return { state: 'expired', daysRemaining: diffDays < 0 ? diffDays : null };
  }
  if (diffDays <= WARRANTY_EXPIRING_SOON_DAYS) {
    return { state: 'expiring_soon', daysRemaining: diffDays };
  }
  return { state: 'active', daysRemaining: diffDays };
}

export function snagSeverityBadgeVariant(
  severity: ProjectSnagSeverity,
): 'destructive' | 'warning' | 'outline' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'major') return 'warning';
  return 'outline';
}

export function snagStatusBadgeVariant(
  status: ProjectSnagStatus,
): 'destructive' | 'brand' | 'warning' | 'success' | 'outline' {
  if (status === 'open') return 'warning';
  if (status === 'in_progress') return 'brand';
  if (status === 'fixed') return 'brand';
  if (status === 'verified') return 'success';
  return 'outline';
}

export function snagCoverageBadgeVariant(
  verdict: ProjectSnagCoverageVerdict,
): 'success' | 'warning' | 'destructive' | 'outline' {
  if (verdict === 'covered') return 'success';
  if (verdict === 'billable_change') return 'warning';
  if (verdict === 'out_of_scope') return 'destructive';
  return 'outline';
}

export function warrantyStateBadgeVariant(
  state: WarrantyDisplayState,
): 'success' | 'warning' | 'destructive' | 'secondary' | 'outline' {
  if (state === 'active') return 'success';
  if (state === 'expiring_soon') return 'warning';
  if (state === 'expired') return 'destructive';
  if (state === 'voided') return 'outline';
  return 'secondary';
}

export function retentionStatusBadgeVariant(
  status: ProjectWarrantyRetentionStatus,
): 'outline' | 'warning' | 'brand' | 'success' | 'destructive' {
  if (status === 'held') return 'warning';
  if (status === 'release_proposed') return 'brand';
  if (status === 'released') return 'success';
  if (status === 'forfeited') return 'destructive';
  return 'outline';
}

/**
 * Manager-only status transition gate matching Wave 37C S2 specification:
 * `verified` and `wont_fix` require project manager permissions.
 */
export function canTransitionSnagStatus(
  targetStatus: ProjectSnagStatus,
  canManage: boolean,
): boolean {
  if (targetStatus === 'verified' || targetStatus === 'wont_fix') {
    return canManage;
  }
  return true;
}

/**
 * Matches S1 backend delete RBAC: managers can delete any snag; non-manager writers
 * can only delete non-critical snags they created.
 */
export function canDeleteSnagItem(
  snag: Pick<ProjectSnagItem, 'severity' | 'createdBy'>,
  canWrite: boolean,
  canManage: boolean,
  currentUserId: string | null | undefined,
): boolean {
  if (!canWrite) return false;
  if (canManage) return true;
  if (snag.severity === 'critical') return false;
  return Boolean(currentUserId && snag.createdBy && snag.createdBy === currentUserId);
}

/**
 * Validates and normalizes a Client Portal URL for QR warranty sticker encoding.
 * Accepts https:// (or localhost http:// for local dev) pointing to /-/portal,
 * or a relative /-/portal path expanded against the provided origin.
 * Rejects javascript:, data:, control chars, and overly long strings that exceed QR limits.
 */
export function normalizeWarrantyStickerPortalUrl(
  rawInput: string,
  origin: string = typeof window !== 'undefined' ? window.location.origin : '',
): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }

  let candidate = trimmed;
  if (trimmed.startsWith(`${PROJECT_PORTAL_PAGE_PREFIX}#`) || trimmed.startsWith(`${PROJECT_PORTAL_PAGE_PREFIX}/`)) {
    const cleanOrigin = origin.replace(/\/+$/, '');
    if (!cleanOrigin) return null;
    candidate = `${cleanOrigin}${trimmed}`;
  }

  try {
    const parsed = new URL(candidate);
    const isLocalHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]');
    if (parsed.protocol !== 'https:' && !isLocalHttp) return null;
    let portalToken: string | null = null;
    if (parsed.pathname === PROJECT_PORTAL_PAGE_PREFIX) {
      const hashToken = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : '';
      if (PROJECT_PORTAL_TOKEN_PATTERN.test(hashToken)) {
        portalToken = hashToken;
      }
    } else if (parsed.pathname.startsWith(`${PROJECT_PORTAL_PAGE_PREFIX}/`)) {
      const pathToken = parsed.pathname.slice(`${PROJECT_PORTAL_PAGE_PREFIX}/`.length);
      if (PROJECT_PORTAL_TOKEN_PATTERN.test(pathToken)) {
        portalToken = pathToken;
      }
    }
    if (!portalToken) return null;
    const href = parsed.href;
    if (new TextEncoder().encode(href).length > QR_MAX_UTF8_BYTES) return null;
    return href;
  } catch {
    return null;
  }
}

/**
 * Produces a concise plain-text coverage summary for the printed A6/thermal warranty sticker.
 * Strips markdown syntax cleanly without rendering raw HTML.
 */
export function plainWarrantyCoveragePreview(scopeMd: string | null | undefined, maxLen = 220): string {
  if (!scopeMd) return '';
  const cleaned = scopeMd
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]|>)\s+/gm, '')
    .replace(/(\*\*|__|~~)/g, '')
    .replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|$|[.,;:!?])/g, '$1$2')
    .replace(/[*~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 3).trimEnd()}...`;
}
