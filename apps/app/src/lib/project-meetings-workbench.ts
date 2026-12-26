// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for bidirectional Projects <-> Meetings actions and clickable CRM/Project MeetingLinks (#12116).
import { resolveLinkedMeetingsSlug } from './linked-meetings-utils.ts';

export const PROJECT_RECORD_TITLE_MAX = 200;

const UNSAFE_SEGMENT_RE = /[/?#\\\s\p{Cc}]/u;
const CONTROL_OR_BIDI_RE = /[\p{Cc}\p{Cf}\p{Cs}]+/gu;
const WHITESPACE_RUN_RE = /\s+/gu;

export interface LinkableProjectMeetingCandidate {
  readonly id: string;
  readonly title: string;
  readonly startedAt: string | null;
  readonly recorderUserId: string;
}

export interface ProjectMeetingRecordSearch {
  readonly projectId: string;
  readonly title?: string;
}

export type MeetingLinkRouteTarget =
  | {
      readonly kind: 'party';
      readonly to: '/$slug/contacts';
      readonly params: { readonly slug: string };
      readonly search: { readonly c: string };
    }
  | {
      readonly kind: 'deal';
      readonly to: '/$slug/deals';
      readonly params: { readonly slug: string };
      readonly search: { readonly deal: string };
    }
  | {
      readonly kind: 'project';
      readonly to: '/$slug/projects/$id';
      readonly params: { readonly slug: string; readonly id: string };
      readonly search?: undefined;
    };

function parseRouteSegment(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '.' || trimmed === '..' || UNSAFE_SEGMENT_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function sanitizeRecordTitle(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw.replace(CONTROL_OR_BIDI_RE, ' ').replace(WHITESPACE_RUN_RE, ' ').trim();
  if (cleaned.length <= PROJECT_RECORD_TITLE_MAX) return cleaned;
  let out = '';
  for (const ch of cleaned) {
    if (out.length + ch.length > PROJECT_RECORD_TITLE_MAX) break;
    out += ch;
  }
  return out.trim();
}

/**
 * Filters `meetings.list` rows to those the current user recorded and that are not already linked
 * to the project (ADR-0047: fails closed to [] when currentUserId is absent).
 */
export function filterLinkableProjectMeetings<T extends LinkableProjectMeetingCandidate>(
  meetings: readonly T[],
  linkedMeetingIds: ReadonlySet<string>,
  currentUserId: string | null | undefined,
): T[] {
  if (typeof currentUserId !== 'string' || currentUserId.trim() === '') return [];
  return meetings.filter((m) => m.recorderUserId === currentUserId && !linkedMeetingIds.has(m.id));
}

/**
 * Builds `/$slug/meetings/record` search params prefilled for a project (`{ projectId, title? }`).
 * Returns null if projectId is blank or unsafe as a route parameter.
 */
export function buildProjectMeetingRecordSearch(
  projectId: string,
  projectName?: string | null,
): ProjectMeetingRecordSearch | null {
  const cleanProjectId = parseRouteSegment(projectId);
  if (cleanProjectId === null) return null;
  const cleanTitle = sanitizeRecordTitle(projectName);
  return cleanTitle !== '' ? { projectId: cleanProjectId, title: cleanTitle } : { projectId: cleanProjectId };
}

/**
 * Resolves a meeting link item (`party`, `deal`, or `project`) to its typed route target,
 * respecting org slug hygiene, target ID hygiene, and installed module flags.
 */
export function resolveMeetingLinkTarget(
  link: { readonly kind: string; readonly targetId: string },
  rawSlug: unknown,
  modules: { readonly crmOn: boolean; readonly projectsOn: boolean },
): MeetingLinkRouteTarget | null {
  const slug = resolveLinkedMeetingsSlug(rawSlug);
  if (slug === null) return null;
  const targetId = parseRouteSegment(link.targetId);
  if (targetId === null) return null;
  if (link.kind === 'party') {
    if (!modules.crmOn) return null;
    return { kind: 'party', to: '/$slug/contacts', params: { slug }, search: { c: targetId } };
  }
  if (link.kind === 'deal') {
    if (!modules.crmOn) return null;
    return { kind: 'deal', to: '/$slug/deals', params: { slug }, search: { deal: targetId } };
  }
  if (link.kind === 'project') {
    if (!modules.projectsOn) return null;
    return { kind: 'project', to: '/$slug/projects/$id', params: { slug, id: targetId } };
  }
  return null;
}
