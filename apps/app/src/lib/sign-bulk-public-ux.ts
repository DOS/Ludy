// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for eSign Bulk Send progress overview and
// Public Direct Link / Template Hub Vietnamese diacritic-aware search (Slice 94, #8995).
import type { SignBulkRecipientStatus } from './sign-api.ts';

export interface SignBulkMetricRecipient {
  readonly status: SignBulkRecipientStatus;
}

export interface SignBulkBatchMetrics {
  readonly total: number;
  readonly completed: number;
  readonly waiting: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly completionPercent: number;
}

export interface PublicHubFilterableTemplate {
  readonly title: string;
  readonly description?: string | null | undefined;
  readonly roleLabel?: string | null | undefined;
}

/**
 * Computes 1-glance bulk batch recipient counts and completion percentage deterministically.
 * `sent` counts as completed; `queued` and `merging` count as waiting.
 */
export function computeBulkBatchMetrics(
  recipients: readonly SignBulkMetricRecipient[],
): SignBulkBatchMetrics {
  const total = recipients.length;
  if (total === 0) {
    return {
      total: 0,
      completed: 0,
      waiting: 0,
      failed: 0,
      cancelled: 0,
      completionPercent: 0,
    };
  }

  let completed = 0;
  let waiting = 0;
  let failed = 0;
  let cancelled = 0;

  for (const recipient of recipients) {
    switch (recipient.status) {
      case 'sent':
        completed += 1;
        break;
      case 'queued':
      case 'merging':
        waiting += 1;
        break;
      case 'failed':
        failed += 1;
        break;
      case 'cancelled':
        cancelled += 1;
        break;
    }
  }

  const rawPercent = Math.round((completed / total) * 100);
  const completionPercent = Math.max(0, Math.min(100, rawPercent));

  return {
    total,
    completed,
    waiting,
    failed,
    cancelled,
    completionPercent,
  };
}

/**
 * Picks the active recipient status tab to jump to when the user clicks the Waiting quick-jump button.
 */
export function resolveBulkWaitingFilterStatus(
  recipients: readonly SignBulkMetricRecipient[],
): 'queued' | 'merging' {
  for (const recipient of recipients) {
    if (recipient.status === 'queued') return 'queued';
  }
  for (const recipient of recipients) {
    if (recipient.status === 'merging') return 'merging';
  }
  return 'queued';
}

/**
 * Folds Vietnamese text for instant diacritic-insensitive public hub search:
 * maps đ/Đ -> d, strips Unicode combining marks (NFD), lowercases, and collapses whitespace.
 */
export function foldPublicSearchText(input: string): string {
  return input
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Filters public hub templates by diacritic-folded title, description, and role label.
 * 100% client-side, deterministic, zero-AI.
 */
export function filterPublicHubTemplates<T extends PublicHubFilterableTemplate>(
  templates: readonly T[],
  query: string,
): T[] {
  const foldedQuery = foldPublicSearchText(query);
  if (!foldedQuery) {
    return [...templates];
  }
  const tokens = foldedQuery.split(' ').filter(Boolean);
  return templates.filter((template) => {
    const haystack = foldPublicSearchText(
      `${template.title} ${template.description ?? ''} ${template.roleLabel ?? ''}`,
    );
    return tokens.every((token) => haystack.includes(token));
  });
}
