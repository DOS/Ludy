// SPDX-License-Identifier: AGPL-3.0-only
// Shared pure scope and date guards for LinkedMeetings and ProjectMeetingsCard (#11276).

/** Resolves a route org slug to a non-empty safe path segment, or null to fail closed without rendering broken links. */
export function resolveLinkedMeetingsSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed === '' ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed === 'undefined' ||
    trimmed === 'null' ||
    /[/?#\\\s\p{Cc}]/u.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/** Validates a timestamp before formatting and guards against unexpected RangeError so malformed dates degrade cleanly. */
export function formatSafeDate(
  value: string | null | undefined,
  formatDate: (date: string) => string,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || !Number.isFinite(Date.parse(trimmed))) return null;
  try {
    const formatted = formatDate(trimmed).trim();
    return formatted === '' ? null : formatted;
  } catch {
    return null;
  }
}
