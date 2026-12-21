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
  focusKioskOffline?: boolean;
  focusKioskHighSkew?: boolean;
  focusKioskPin?: boolean;
}

export type TeamworkDeepLinkSection = 'my-work' | 'projects' | 'notes';

export interface TeamworkDeepLinkRoute {
  kind: 'teamwork';
  orgSlug: string;
  section: TeamworkDeepLinkSection;
  projectId?: string;
  noteId?: string;
}

export type NativePushRoute =
  | { kind: 'approval'; orgSlug: string; proposalId: string }
  | { kind: 'conversation'; orgSlug: string; conversationId: string }
  | { kind: 'meeting'; orgSlug: string; meetingId: string }
  | HrDeepLinkRoute
  | TeamworkDeepLinkRoute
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

function readSingleUuidParam(
  searchParams: URLSearchParams,
  key: string,
): { present: false; value: null } | { present: true; value: string | null } {
  const values = searchParams.getAll(key);
  if (values.length === 0) return { present: false, value: null };
  if (values.length > 1) return { present: true, value: null };
  return { present: true, value: validUuid(values[0]) };
}

function routeHrPath(orgSlug: string, rest: readonly string[], searchParams: URLSearchParams): HrDeepLinkRoute | null {
  if (rest.length !== 2) return null;
  const section = rest[1];
  if (section === 'my') {
    const periodParam = readSingleUuidParam(searchParams, 'timesheetPeriodId');
    if (periodParam.present && !periodParam.value) return null;
    const timesheetPeriodId = periodParam.value;

    const runParam = readSingleUuidParam(searchParams, 'runId');
    if (runParam.present && !runParam.value) return null;
    const runId = runParam.value;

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
    if (rawTab === 'kiosk_offline' || rawTab === 'kiosk-offline') {
      return { kind: 'hr', orgSlug, tab: 'team', focusKioskOffline: true };
    }
    if (rawTab === 'kiosk_anomalies' || rawTab === 'kiosk-anomalies') {
      return {
        kind: 'hr',
        orgSlug,
        tab: 'team',
        focusKioskOffline: true,
        focusKioskHighSkew: true,
      };
    }
    if (rawTab === 'kiosk_pin' || rawTab === 'kiosk-pin') {
      return {
        kind: 'hr',
        orgSlug,
        tab: 'attendance',
        attendanceSection: 'checkin',
        focusKioskPin: true,
      };
    }
    if (rawTab === '' || rawTab === 'checkin' || rawTab === 'shifts') {
      return { kind: 'hr', orgSlug, tab: 'attendance', attendanceSection: 'checkin' };
    }
    return null;
  }

  if (section === 'attendance') {
    const periodParam = readSingleUuidParam(searchParams, 'timesheetPeriodId');
    if (periodParam.present && !periodParam.value) return null;
    const timesheetPeriodId = periodParam.value;

    const rawTab = searchParams.get('tab')?.trim().toLowerCase() ?? '';
    if (rawTab === 'approvals') {
      return { kind: 'hr', orgSlug, tab: 'team' };
    }
    if (rawTab === 'kiosk_offline' || rawTab === 'kiosk-offline') {
      return { kind: 'hr', orgSlug, tab: 'team', focusKioskOffline: true };
    }
    if (rawTab === 'kiosk_anomalies' || rawTab === 'kiosk-anomalies') {
      return {
        kind: 'hr',
        orgSlug,
        tab: 'team',
        focusKioskOffline: true,
        focusKioskHighSkew: true,
      };
    }
    if (rawTab === 'kiosk_pin' || rawTab === 'kiosk-pin') {
      return {
        kind: 'hr',
        orgSlug,
        tab: 'attendance',
        attendanceSection: 'checkin',
        focusKioskPin: true,
      };
    }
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
    if (rawTab === '' || rawTab === 'checkin' || rawTab === 'shifts') {
      return { kind: 'hr', orgSlug, tab: 'attendance', attendanceSection: 'checkin' };
    }
    return null;
  }

  if (section === 'payroll') {
    const runParam = readSingleUuidParam(searchParams, 'runId');
    if (runParam.present && !runParam.value) return null;
    const runId = runParam.value;
    return { kind: 'hr', orgSlug, tab: 'payslips', ...(runId ? { runId } : {}) };
  }

  if (section === 'employees') {
    const empParam = readSingleUuidParam(searchParams, 'employeeId');
    if (empParam.present && !empParam.value) return null;
    const employeeId = empParam.value;
    return {
      kind: 'hr',
      orgSlug,
      tab: 'team',
      ...(employeeId ? { employeeId } : {}),
    };
  }

  return null;
}

function routeTeamworkPath(
  orgSlug: string,
  rest: readonly string[],
  searchParams: URLSearchParams,
): TeamworkDeepLinkRoute | null {
  const section = rest[0];
  if (section === 'my-work') {
    if (rest.length !== 1) return null;
    const projectParam = readSingleUuidParam(searchParams, 'projectId');
    if (projectParam.present && !projectParam.value) return null;
    return {
      kind: 'teamwork',
      orgSlug,
      section: 'my-work',
      ...(projectParam.value ? { projectId: projectParam.value } : {}),
    };
  }
  if (section === 'projects') {
    if (rest.length === 1) {
      const projectParam = readSingleUuidParam(searchParams, 'projectId');
      if (projectParam.present && !projectParam.value) return null;
      return {
        kind: 'teamwork',
        orgSlug,
        section: 'projects',
        ...(projectParam.value ? { projectId: projectParam.value } : {}),
      };
    }
    if (rest.length === 2) {
      const projectId = validUuid(rest[1]);
      return projectId ? { kind: 'teamwork', orgSlug, section: 'projects', projectId } : null;
    }
    return null;
  }
  if (section === 'notes') {
    if (rest.length === 1) {
      const noteParam = readSingleUuidParam(searchParams, 'note');
      if (noteParam.present && !noteParam.value) return null;
      return {
        kind: 'teamwork',
        orgSlug,
        section: 'notes',
        ...(noteParam.value ? { noteId: noteParam.value } : {}),
      };
    }
    if (rest.length === 2) {
      const noteId = validUuid(rest[1]);
      return noteId ? { kind: 'teamwork', orgSlug, section: 'notes', noteId } : null;
    }
    return null;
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
  if (rest[0] === 'my-work' || rest[0] === 'projects' || rest[0] === 'notes') {
    return routeTeamworkPath(orgSlug, rest, parsed.searchParams);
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

  const hasPath = record.path !== undefined && record.path !== null && record.path !== '';
  if (hasPath) {
    return routeFromPath(record.path);
  }

  if (orgSlug) {
    switch (record.kind) {
      case 'hr.approval_waiting':
        return { kind: 'hr', orgSlug, tab: 'team' };
      case 'hr.kiosk_offline_pending':
        return { kind: 'hr', orgSlug, tab: 'team', focusKioskOffline: true };
      case 'hr.kiosk_anomaly_review':
        return {
          kind: 'hr',
          orgSlug,
          tab: 'team',
          focusKioskOffline: true,
          focusKioskHighSkew: true,
        };
      case 'hr.attendance_reminder':
      case 'hr.shift_published':
        return { kind: 'hr', orgSlug, tab: 'attendance', attendanceSection: 'checkin' };
      case 'hr.timesheet_published':
        return {
          kind: 'hr',
          orgSlug,
          tab: 'attendance',
          attendanceSection: 'timesheet',
          ...(subjectId ? { timesheetPeriodId: subjectId } : {}),
        };
      case 'hr.payslip_published':
        return {
          kind: 'hr',
          orgSlug,
          tab: 'payslips',
          ...(subjectId ? { runId: subjectId } : {}),
        };
      case 'notes.todo_reminder':
      case 'teamwork.my_work':
        return { kind: 'teamwork', orgSlug, section: 'my-work' };
      default:
        break;
    }
  }
  return null;
}
