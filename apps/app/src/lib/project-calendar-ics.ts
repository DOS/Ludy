// SPDX-License-Identifier: AGPL-3.0-only
// Client-side helpers for Wave 23 Slice 2 (#9409, Refs #9407):
// 1-click project calendar .ics snapshot export and webcal:// / https:// subscription URL formatting.
import {
  buildProjectCalendarIcs,
  isCalendarDate,
  type ProjectCalendarIcsMilestone,
  type ProjectCalendarIcsTask,
  type ProjectMilestone,
  type ProjectTaskCard,
} from '@ludy/kernel-contract';

export const projectCalendarFeedHttpsUrl = (origin: string, token: string): string =>
  `${origin.replace(/\/+$/, '')}/cal/${token}.ics`;

export const projectCalendarFeedWebcalUrl = (httpsUrl: string): string =>
  httpsUrl.replace(/^https?:\/\//i, 'webcal://');

export async function copyTextWithFallback(value: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to execCommand fallback when Clipboard API permission is unavailable.
    }
  }
  try {
    if (typeof document !== 'undefined') {
      const area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.left = '-9999px';
      area.style.top = '0';
      document.body.appendChild(area);
      try {
        area.focus();
        area.select();
        return document.execCommand('copy');
      } finally {
        document.body.removeChild(area);
      }
    }
  } catch {
    return false;
  }
  return false;
}

export interface ProjectCalendarSnapshotOptions {
  projectId: string;
  projectName?: string | null | undefined;
  orgSlug?: string | null | undefined;
  tasks: readonly ProjectTaskCard[];
  milestones: readonly ProjectMilestone[];
  includeMilestones?: boolean | undefined;
  includeTasks?: boolean | undefined;
  showCompleted?: boolean | undefined;
  privacyMasked?: boolean | undefined;
  origin?: string | undefined;
  locale?: 'vi' | 'en' | undefined;
  now?: Date | undefined;
}

function sanitizeFileToken(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned.slice(0, 12) || 'project';
}

/** Builds a local .ics snapshot from dated project tasks and milestones, or null count=0 if empty. */
export function buildProjectSnapshotIcs(opts: ProjectCalendarSnapshotOptions): {
  ics: string | null;
  count: number;
} {
  const includeMilestones = opts.includeMilestones ?? true;
  const includeTasks = opts.includeTasks ?? true;
  const showCompleted = opts.showCompleted ?? true;

  const milestones: ProjectCalendarIcsMilestone[] = includeMilestones
    ? opts.milestones
        .filter((m) => m.status !== 'archived' && typeof m.targetOn === 'string' && isCalendarDate(m.targetOn))
        .map((m) => ({
          id: m.id,
          targetOn: m.targetOn!,
          status: m.status,
          name: m.name,
        }))
    : [];

  const tasks: ProjectCalendarIcsTask[] = includeTasks
    ? opts.tasks
        .filter((t) => {
          if (t.status === 'cancelled') return false;
          if (!showCompleted && t.status === 'done') return false;
          if (!t.due) return false;
          return !Number.isNaN(Date.parse(t.due));
        })
        .map((t) => ({
          id: t.id,
          due: t.due!,
          status: t.status,
          priority: t.priority,
          tainted: t.tainted,
          title: t.title,
        }))
    : [];

  const count = milestones.length + tasks.length;
  if (count === 0) {
    return { ics: null, count: 0 };
  }

  const ics = buildProjectCalendarIcs(
    {
      slug: opts.orgSlug ?? null,
      projectId: opts.projectId,
      projectName: opts.projectName ?? null,
      privacyMasked: opts.privacyMasked ?? false,
      includeMilestones,
      includeTasks,
      milestones,
      tasks,
    },
    {
      publicUrl: opts.origin ?? '',
      now: opts.now ?? new Date(),
      locale: opts.locale ?? 'vi',
      uidPrefix: 'snap',
    },
  );

  return { ics, count };
}

/** Triggers a browser download of `ludy-project-<id>.ics` when at least one scheduled item exists. */
export function downloadProjectCalendarIcs(opts: ProjectCalendarSnapshotOptions): {
  exported: boolean;
  count: number;
} {
  const { ics, count } = buildProjectSnapshotIcs(opts);
  if (
    !ics ||
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return { exported: false, count };
  }

  const filename = `ludy-project-${sanitizeFileToken(opts.projectId)}.ics`;
  const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    document.body.removeChild(anchor);
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } else if (typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(objectUrl);
    }
  }
  return { exported: true, count };
}
