// SPDX-License-Identifier: AGPL-3.0-only
// Parses content-free native push tap payloads into typed mobile navigation targets (#4883, ADR-0059).

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]?$/i;

export type HrDeepLinkTab = 'attendance' | 'requests' | 'payslips' | 'team';
export type HrAttendanceSection = 'checkin' | 'corrections' | 'timesheet';

export interface HrDeepLinkRoute {
  kind: 'hr';
  orgSlug: string;
  tab: HrDeepLinkTab;
  attendanceSection?: HrAttendanceSection;
  timesheetPeriodId?: string;
  runId?: string;
  employeeId?: string;
}

export type NativePushRoute =
  | { kind: 'approval'; orgSlug: string; proposalId: string }
  | { kind: 'conversation'; orgSlug: string; conversationId: string }
  | { kind: 'meeting'; orgSlug: string; meetingId: string }
  | HrDeepLinkRoute
  | { kind: 'inbox'; orgSlug: string };

function validUuid(value: unknown): string | null {
  return typeof value === 'string' && UUID_RE.test(value.trim()) ? value.trim().toLowerCase() : null;
}

function validSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SLUG_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function hasControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasTraversalSegment(rawPath: string): boolean {
  const pathOnly = rawPath.split(/[?#]/, 1)[0] ?? '';
  if (pathOnly.includes('//')) return true;
  for (const segment of pathOnly.split('/')) {
    if (!segment) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (
      segment === '.' ||
      segment === '..' ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\')
    ) {
      return true;
    }
  }
  return false;
}

function routeHrPath(orgSlug: string, rest: readonly string[], searchParams: URLSearchParams): HrDeepLinkRoute | null {
  if (rest.length !== 2) return null;
  const section = rest[1];
  if (section === 'my') {
    const hasTimesheetPeriodId = searchParams.has('timesheetPeriodId');
    const timesheetPeriodId = hasTimesheetPeriodId ? validUuid(searchParams.get('timesheetPeriodId')) : null;
    if (hasTimesheetPeriodId && !timesheetPeriodId) return null;

    const hasRunId = searchParams.has('runId');
    const runId = hasRunId ? validUuid(searchParams.get('runId')) : null;
    if (hasRunId && !runId) return null;

    const rawTab = searchParams.get('tab')?.trim().toLowerCase() ?? '';
    if (rawTab === 'corrections') {
      return { kind: 'hr', orgSlug, tab: 'attendance', attendanceSection: 'corrections' };
    }
    if (rawTab === 'timesheet' || (rawTab === '' && timesheetPeriodId)) {
      return {
        kind: 'hr',
        orgSlug,
        tab: 'attendance',
        attendanceSection: 'timesheet',
        ...(timesheetPeriodId ? { timesheetPeriodId } : {}),
      };
    }
    if (rawTab === 'payslips' || (rawTab === '' && runId)) {
      return {
        kind: 'hr',
        orgSlug,
        tab: 'payslips',
        ...(runId ? { runId } : {}),
      };
    }
    if (rawTab === '' || rawTab === 'checkin' || rawTab === 'shifts') {
      return { kind: 'hr', orgSlug, tab: 'attendance', attendanceSection: 'checkin' };
    }
    return null;
  }

  if (section === 'attendance') {
    const rawTab = searchParams.get('tab')?.trim().toLowerCase() ?? '';
    if (rawTab === 'approvals') {
      return { kind: 'hr', orgSlug, tab: 'team' };
    }
    if (rawTab === 'corrections') {
      return { kind: 'hr', orgSlug, tab: 'attendance', attendanceSection: 'corrections' };
    }
    if (rawTab === 'timesheet') {
      return { kind: 'hr', orgSlug, tab: 'attendance', attendanceSection: 'timesheet' };
    }
    if (rawTab === '' || rawTab === 'checkin' || rawTab === 'shifts') {
      return { kind: 'hr', orgSlug, tab: 'attendance', attendanceSection: 'checkin' };
    }
    return null;
  }

  if (section === 'payroll') {
    const hasRunId = searchParams.has('runId');
    const runId = hasRunId ? validUuid(searchParams.get('runId')) : null;
    if (hasRunId && !runId) return null;
    return { kind: 'hr', orgSlug, tab: 'payslips', ...(runId ? { runId } : {}) };
  }

  if (section === 'employees') {
    const hasEmployeeId = searchParams.has('employeeId');
    const employeeId = hasEmployeeId ? validUuid(searchParams.get('employeeId')) : null;
    if (hasEmployeeId && !employeeId) return null;
    return {
      kind: 'hr',
      orgSlug,
      tab: 'team',
      ...(employeeId ? { employeeId } : {}),
    };
  }

  return null;
}

function routeFromPath(rawPath: unknown): NativePushRoute | null {
  if (typeof rawPath !== 'string' || hasControlChar(rawPath)) return null;
  const trimmed = rawPath.trim();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    hasTraversalSegment(trimmed)
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, 'https://app.invalid');
  } catch {
    return null;
  }
  if (parsed.origin !== 'https://app.invalid') return null;

  const segments = parsed.pathname.split('/').filter((s) => s.length > 0);
  const offset = segments[0] === 'o' ? 1 : 0;
  const orgSlug = validSlug(segments[offset]);
  if (!orgSlug) return null;

  const rest = segments.slice(offset + 1);
  if (rest[0] === 'inbox') {
    if (rest.length === 1) return { kind: 'inbox', orgSlug };
    if (rest.length === 2) {
      const proposalId = validUuid(rest[1]);
      return proposalId ? { kind: 'approval', orgSlug, proposalId } : null;
    }
    return null;
  }
  if (rest.length === 2 && rest[0] === 'social' && rest[1] === 'inbox') {
    const conversationId = validUuid(parsed.searchParams.get('c'));
    return conversationId ? { kind: 'conversation', orgSlug, conversationId } : { kind: 'inbox', orgSlug };
  }
  if (rest[0] === 'meetings') {
    if (rest.length === 2) {
      const meetingId = validUuid(rest[1]);
      return meetingId ? { kind: 'meeting', orgSlug, meetingId } : null;
    }
    return null;
  }
  if (rest[0] === 'hr') {
    return routeHrPath(orgSlug, rest, parsed.searchParams);
  }
  return null;
}

export function parseNativePushRoute(data: unknown): NativePushRoute | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const orgSlug = validSlug(record.orgSlug);
  const subjectId = validUuid(record.subjectId);

  if (orgSlug && record.kind === 'kernel.approval_waiting') {
    return subjectId ? { kind: 'approval', orgSlug, proposalId: subjectId } : { kind: 'inbox', orgSlug };
  }
  if (orgSlug && record.kind === 'kernel.conversation_new') {
    return subjectId ? { kind: 'conversation', orgSlug, conversationId: subjectId } : { kind: 'inbox', orgSlug };
  }
  return routeFromPath(record.path);
}
