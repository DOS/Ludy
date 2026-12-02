// SPDX-License-Identifier: AGPL-3.0-only
// Client-side fetch and helper utilities for Projects Client Portals (Refs #5893, ADR-0062).
// Tokens travel strictly in POST JSON bodies with credentials omitted and Referrer-Policy: no-referrer.
import {
  PROJECT_PORTAL_TOKEN_PATTERN,
  zProjectPortalPublicView,
  type ProjectPortalPublicTask,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { apiErrorFromResponse } from './errors.ts';

type PortalTaskStatus = ProjectPortalPublicTask['status'];

export type ProjectPortalLoadResult =
  | { kind: 'ok'; view: ProjectPortalPublicView }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' };

export const PORTAL_STATUS_ORDER: readonly PortalTaskStatus[] = [
  'in_progress',
  'in_review',
  'waiting',
  'todo',
  'done',
  'cancelled',
];

export async function loadProjectPortalView(
  rawToken: string,
  doFetch: typeof fetch = fetch,
): Promise<ProjectPortalLoadResult> {
  const token = rawToken.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
    return { kind: 'invalid' };
  }
  const res = await doFetch(apiUrl('/api/projects/portal/view'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return { kind: 'invalid' };
  if (res.status === 429) return { kind: 'rateLimited' };
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectPortalPublicView.safeParse(json);
  return parsed.success ? { kind: 'ok', view: parsed.data } : { kind: 'invalid' };
}

export const portalShareUrl = (origin: string, path: string): string =>
  `${origin.replace(/\/+$/, '')}${path}`;

export function groupPortalTasksByStatus(
  tasks: readonly ProjectPortalPublicTask[],
): Array<{ status: PortalTaskStatus; items: ProjectPortalPublicTask[] }> {
  const buckets = new Map<PortalTaskStatus, ProjectPortalPublicTask[]>();
  for (const task of tasks) {
    const arr = buckets.get(task.status) ?? [];
    arr.push(task);
    buckets.set(task.status, arr);
  }
  const grouped: Array<{ status: PortalTaskStatus; items: ProjectPortalPublicTask[] }> = [];
  for (const status of PORTAL_STATUS_ORDER) {
    const items = buckets.get(status);
    if (items && items.length > 0) {
      grouped.push({ status, items });
    }
  }
  return grouped;
}
