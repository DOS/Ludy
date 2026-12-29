// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers and O(1) suppression pub-sub for the desktop Vy Floating Bottom Dock (#10345).
import { useEffect, useSyncExternalStore } from 'react';
import type { AppId } from './apps.ts';
import type { Role } from './members.ts';
import { parseOrgPathname } from './org-path.ts';

export interface VyDockSuggestion {
  readonly id: string;
  readonly labelKey: string;
  readonly promptKey: string;
}

export interface VyBackgroundRunStatus {
  readonly running: boolean;
  readonly label: string | null;
}

export const VY_DOCK_MINIMIZED_STORAGE_KEY = 'ludy:vy-dock:minimized';

const HIDDEN_SCREEN_PREFIXES = ['messenger', 'vy', 'sign/ceremony'] as const;
const COMPACT_SCREEN_PREFIXES = ['social/inbox'] as const;

function matchesScreenPrefixes(screen: string, prefixes: readonly string[]): boolean {
  const normalized = screen.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!normalized) return false;
  return prefixes.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

function matchesPathnamePrefixes(pathname: string, prefixes: readonly string[]): boolean {
  const parsed = parseOrgPathname(pathname);
  if (parsed) {
    if (matchesScreenPrefixes(parsed.screen, prefixes)) return true;
    // Bare paths without an org prefix (/messenger, /vy, /social/inbox, /sign/ceremony)
    if (!parsed.legacy && parsed.segments.length === 0) {
      return matchesScreenPrefixes(parsed.slug, prefixes);
    }
    const slugLower = parsed.slug.toLowerCase();
    if (!parsed.legacy && (slugLower === 'social' || slugLower === 'sign')) {
      return matchesScreenPrefixes(`${slugLower}/${parsed.screen}`, prefixes);
    }
    return false;
  }
  const clean = pathname.split(/[?#]/, 1)[0] ?? '';
  return matchesScreenPrefixes(clean, prefixes);
}

/**
 * Returns true when the Vy Floating Bottom Dock should auto-hide on the given pathname.
 * Covers /messenger, /vy, and /sign/ceremony (both /$slug/... and /o/$slug/...,
 * plus bare paths without an org prefix, normalizing trailing slashes and query/hash suffixes).
 */
export function isVyDockHiddenPath(pathname: string): boolean {
  return matchesPathnamePrefixes(pathname, HIDDEN_SCREEN_PREFIXES);
}

/**
 * Returns true when the Vy Floating Bottom Dock should render as a compact, non-overlapping
 * bottom-right trigger that expands on demand (CRM Customer Inbox /social/inbox, #13287).
 * Covers both /$slug/social/inbox and /o/$slug/social/inbox plus bare /social/inbox paths.
 */
export function isVyDockCompactPath(pathname: string): boolean {
  return matchesPathnamePrefixes(pathname, COMPACT_SCREEN_PREFIXES);
}

function makeSuggestion(id: string): VyDockSuggestion {
  return {
    id,
    labelKey: `suggestions.${id}.label`,
    promptKey: `suggestions.${id}.prompt`,
  };
}

const GENERAL_SUGGESTIONS: readonly VyDockSuggestion[] = [
  makeSuggestion('overviewToday'),
  makeSuggestion('overviewPriorities'),
  makeSuggestion('overviewDelegate'),
];

/**
 * Returns 2 to 3 screen-contextual prompt suggestions for Vy, strictly filtered by enabled
 * modules and member role (for example, regular HR members never see manager payroll or approval prompts).
 */
export function getVyDockSuggestions(input: {
  pathname: string;
  appId: AppId | null;
  modules: readonly string[];
  role: Role | undefined;
}): readonly VyDockSuggestion[] {
  const moduleSet = new Set(input.modules);
  const isManager = input.role === 'owner' || input.role === 'admin';
  const isMember = input.role === 'member';
  const canWrite = isManager || isMember;

  const picked: VyDockSuggestion[] = [];
  const add = (id: string) => {
    if (picked.length >= 3) return;
    if (picked.some((item) => item.id === id)) return;
    picked.push(makeSuggestion(id));
  };

  switch (input.appId) {
    case 'crm': {
      if (moduleSet.has('crm')) {
        add('crmPipeline');
        add('crmFollowUps');
        add('crmQuotes');
      }
      break;
    }
    case 'finance': {
      if (moduleSet.has('finance')) {
        add('financeApAr');
        add('financeCashflow');
        if (canWrite) {
          add('financeClose');
        } else {
          add('financeMargin');
        }
      }
      break;
    }
    case 'work': {
      if (moduleSet.has('projects') || moduleSet.has('notes')) {
        add('teamworkPriorities');
      }
      if (moduleSet.has('projects')) {
        add('teamworkBlockers');
      }
      break;
    }
    case 'notes': {
      if (moduleSet.has('notes')) {
        add('teamworkNotes');
      }
      break;
    }
    case 'meetings': {
      if (moduleSet.has('meetings')) {
        add('teamworkNotes');
      }
      break;
    }
    case 'calendar':
    case 'mail': {
      if (moduleSet.has('projects') || moduleSet.has('notes')) {
        add('teamworkPriorities');
      }
      break;
    }
    case 'marketing': {
      if (moduleSet.has('social')) {
        add('marketingPosts');
      }
      if (moduleSet.has('ads') || moduleSet.has('social')) {
        add('marketingCampaigns');
      }
      if (moduleSet.has('email')) {
        add('marketingEmail');
      }
      break;
    }
    case 'hr': {
      if (moduleSet.has('hr')) {
        if (isManager) {
          add('hrManagerApprovals');
          add('hrManagerPayroll');
          add('hrManagerRecruiting');
        } else if (isMember) {
          add('hrMemberLeave');
          add('hrMemberPayslip');
          add('hrMemberAttendance');
        }
      }
      break;
    }
    case 'sign': {
      if (moduleSet.has('sign')) {
        add('signWaiting');
        add('signExpiring');
        if (canWrite) {
          add('signPrepare');
        }
      }
      break;
    }
    default: {
      add('overviewToday');
      if (moduleSet.has('finance')) {
        add('financeCashflow');
      } else if (moduleSet.has('projects') || moduleSet.has('notes')) {
        add('teamworkPriorities');
      }
      add('overviewPriorities');
      break;
    }
  }

  for (const fallback of GENERAL_SUGGESTIONS) {
    if (picked.length >= 2) break;
    add(fallback.id);
  }

  return picked;
}

export function readVyDockMinimized(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(VY_DOCK_MINIMIZED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeVyDockMinimized(minimized: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (minimized) {
      window.localStorage.setItem(VY_DOCK_MINIMIZED_STORAGE_KEY, '1');
    } else {
      window.localStorage.removeItem(VY_DOCK_MINIMIZED_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function resetVyDockMinimized(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(VY_DOCK_MINIMIZED_STORAGE_KEY);
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

let suppressionCount = 0;
const suppressionListeners = new Set<() => void>();

function notifySuppressionListeners(): void {
  for (const listener of suppressionListeners) {
    listener();
  }
}

/**
 * Increments the bottom-overlay suppression counter and returns an idempotent release function.
 * Used by bottom sticky/fixed bars (such as ProjectBulkActionBar and MyWorkFocusBar) to hide
 * the Vy Floating Bottom Dock in O(1) without a MutationObserver.
 */
export function suppressVyDock(): () => void {
  suppressionCount += 1;
  if (suppressionCount === 1) notifySuppressionListeners();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    suppressionCount = Math.max(0, suppressionCount - 1);
    if (suppressionCount === 0) notifySuppressionListeners();
  };
}

function subscribeVyDockSuppression(listener: () => void): () => void {
  suppressionListeners.add(listener);
  return () => {
    suppressionListeners.delete(listener);
  };
}

export function isVyDockSuppressed(): boolean {
  return suppressionCount > 0;
}

export function useSuppressVyDock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    return suppressVyDock();
  }, [active]);
}

export function useIsVyDockSuppressed(): boolean {
  return useSyncExternalStore(
    subscribeVyDockSuppression,
    isVyDockSuppressed,
    () => false,
  );
}
