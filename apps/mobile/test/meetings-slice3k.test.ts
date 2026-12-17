// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit tests for Mobile Meetings Slice 3k (#9593, Refs #4889):
// post-recording minutes template switcher (built-in + org custom + templateId invariant),
// visibility and readers access control (org/private/attendees, add/remove, recorder self-removal guard),
// safe recorder-only meeting delete (confirmation guard, offline cache & React Query eviction),
// contract schema sync, i18n parity, and MeetingSettingsCard source hygiene/accessibility checks.
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  addMeetingReader,
  deleteMeeting,
  loadMeetingOrgMembers,
  loadMeetingOrgTemplates,
  removeMeetingReader,
  setMeetingSummaryTemplate,
} from '../src/screens/meetings/actions.ts';
import { createMeetingsCache, evictMeetingFromSnapshot } from '../src/screens/meetings/cache.ts';
import {
  BUILT_IN_SUMMARY_TEMPLATES,
  buildMeetingReaderEntries,
  buildSetTemplatePayload,
  builtInSummaryTemplateLabelKey,
  canDeleteMeeting,
  canManageMeetingReaders,
  canSwitchMeetingTemplate,
  evictDeletedMeetingQueries,
  filterActiveOrgTemplates,
  isBuiltInTemplateActive,
  listAddableReaderCandidates,
  resolveActiveMeetingTemplateLabel,
  resolveMeetingVisibilityMode,
  safeMeetingErrorKey,
  SECTIONS_MAX,
  TEMPLATES_ACTIVE_MAX,
  type MeetingDetail,
  type MeetingListItem,
  type MinutesTemplateView,
  type OrgMemberSummary,
} from '../src/screens/meetings/model.ts';
import { memoryStore, SERVER } from './helpers.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_RECORDER = '00000000-0000-4000-8000-000000000101';
const USER_MEMBER_1 = '00000000-0000-4000-8000-000000000102';
const USER_MEMBER_2 = '00000000-0000-4000-8000-000000000103';
const USER_VIEWER = '00000000-0000-4000-8000-000000000104';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const TEMPLATE_1 = '00000000-0000-4000-8000-000000000301';
const TEMPLATE_2 = '00000000-0000-4000-8000-000000000302';
const NOW = 1_764_800_000_000;

interface SafeParseResult {
  success: boolean;
}
interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}
interface ContractExports {
  MEETING_SUMMARY_TEMPLATES: readonly string[];
  TEMPLATES_ACTIVE_MAX: number;
  zMeetingTemplateSet: ContractSchema;
  zMinutesTemplateList: ContractSchema;
  zMeetingReaderAdd: ContractSchema;
  zMeetingReaderRemove: ContractSchema;
  zMeetingRef: ContractSchema;
}

async function loadContract(): Promise<ContractExports> {
  const pkgDir = join(REPO_ROOT, 'packages/kernel-contract');
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
    exports?: Record<string, string | { import?: string; default?: string }>;
    main?: string;
  };
  const rootExport = pkg.exports?.['.'];
  const entry =
    typeof rootExport === 'string'
      ? rootExport
      : typeof rootExport === 'object' && rootExport !== null
        ? (rootExport.import ?? rootExport.default)
        : pkg.main;
  if (typeof entry !== 'string' || entry.length === 0) {
    throw new Error('Missing package entry in packages/kernel-contract/package.json');
  }
  return (await import(/* @vite-ignore */ pathToFileURL(join(pkgDir, entry)).href)) as ContractExports;
}

function makeTemplateView(over: Partial<MinutesTemplateView> = {}): MinutesTemplateView {
  return {
    id: TEMPLATE_1,
    name: 'Biên bản họp bán hàng',
    sections: [
      { key: 's1', title: 'Tổng quan', hint: 'Summary of sales discussion.' },
      { key: 's2', title: 'Chốt giá', hint: 'Prices and terms agreed.' },
    ],
    archived: false,
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
    ...over,
  };
}

function makeMeetingListItem(id: string, title: string): MeetingListItem {
  return {
    id,
    title,
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: USER_RECORDER,
    startedAt: '2026-12-10T08:00:00.000Z',
    endedAt: '2026-12-10T08:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-10',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 1,
    createdAt: '2026-12-10T07:55:00.000Z',
    updatedAt: '2026-12-10T08:35:00.000Z',
    labels: [],
  };
}

function makeMeetingDetail(item: MeetingListItem, over: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    ...item,
    consentMethod: 'told_at_start',
    consentConfirmedBy: USER_RECORDER,
    consentConfirmedAt: '2026-12-10T08:00:00.000Z',
    consentNoticeVersion: '2026-11-v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [USER_MEMBER_1],
    videoRetentionDate: null,
    isRecorder: true,
    minutesTemplate: null,
    ...over,
  };
}

function makeOrgMembers(): OrgMemberSummary[] {
  return [
    { userId: USER_RECORDER, displayName: 'An Nguyen', email: 'an@example.test', role: 'owner' },
    { userId: USER_MEMBER_1, displayName: 'Binh Tran', email: 'binh@example.test', role: 'member' },
    { userId: USER_MEMBER_2, displayName: null, email: 'chi@example.test', role: 'admin' },
    { userId: USER_VIEWER, displayName: 'Dung Viewer', email: 'dung@example.test', role: 'viewer' },
  ];
}

function domainError(code: string, status: number): Error & { code: string; status: number } {
  return Object.assign(new Error(code), { code, status });
}

describe('Mobile Meetings Slice 3k template switcher model & actions', () => {
  it('resolves active template labels including built-in, custom copy, and custom null-copy fallback', () => {
    const translateBuiltIn = (code: (typeof BUILT_IN_SUMMARY_TEMPLATES)[number]) =>
      MESSAGES.vi[builtInSummaryTemplateLabelKey(code)];

    expect(BUILT_IN_SUMMARY_TEMPLATES).toEqual([
      'general',
      'briefing',
      'customer',
      'supplier',
      'one_on_one',
    ]);

    expect(
      resolveActiveMeetingTemplateLabel({
        summaryTemplate: 'briefing',
        minutesTemplate: null,
        translateBuiltIn,
      }),
    ).toEqual({
      label: MESSAGES.vi['meetings.record.template.briefing'],
      isCustom: false,
      sectionCount: 4,
    });

    expect(
      resolveActiveMeetingTemplateLabel({
        summaryTemplate: 'custom',
        minutesTemplate: {
          name: '  Biên bản nghiệm thu  ',
          hash: '0123456789abcdef0123456789abcdef',
          sections: [
            { key: 's1', title: 'Hạng mục', hint: 'Items checked.' },
            { key: 's2', title: 'Kết luận', hint: 'Conclusion.' },
          ],
        },
        translateBuiltIn,
      }),
    ).toEqual({
      label: 'Biên bản nghiệm thu',
      isCustom: true,
      sectionCount: 2,
    });

    // Contract fallback: custom without stored copy behaves as general summary.
    expect(
      resolveActiveMeetingTemplateLabel({
        summaryTemplate: 'custom',
        minutesTemplate: null,
        translateBuiltIn,
      }),
    ).toEqual({
      label: MESSAGES.vi['meetings.record.template.general'],
      isCustom: false,
      sectionCount: 0,
    });

    expect(
      isBuiltInTemplateActive({
        summaryTemplate: 'custom',
        minutesTemplate: null,
        candidate: 'general',
      }),
    ).toBe(true);
    expect(
      isBuiltInTemplateActive({
        summaryTemplate: 'custom',
        minutesTemplate: {
          name: 'Custom',
          hash: '0123456789abcdef0123456789abcdef',
          sections: [{ key: 's1', title: 'A', hint: '' }],
        },
        candidate: 'general',
      }),
    ).toBe(false);
  });

  it('filters active org templates (excluding archived, duplicates, invalid IDs) and bounds count', () => {
    const many = Array.from({ length: TEMPLATES_ACTIVE_MAX + 5 }, (_, idx) =>
      makeTemplateView({
        id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
        name: `Template ${idx + 1}`,
      }),
    );
    expect(filterActiveOrgTemplates(many)).toHaveLength(TEMPLATES_ACTIVE_MAX);

    const filtered = filterActiveOrgTemplates([
      makeTemplateView({ id: TEMPLATE_1, name: '  Mẫu A  ', archived: false }),
      makeTemplateView({ id: TEMPLATE_1.toUpperCase(), name: 'Duplicate A', archived: false }),
      makeTemplateView({ id: TEMPLATE_2, name: 'Archived B', archived: true }),
      makeTemplateView({ id: 'not-a-uuid', name: 'Bad ID', archived: false }),
      makeTemplateView({ id: '00000000-0000-4000-8000-000000000399', name: '   ', archived: false }),
    ]);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.id).toBe(TEMPLATE_1);
    expect(filtered[0]?.name).toBe('Mẫu A');
    expect(filtered[0]?.sections.length).toBeLessThanOrEqual(SECTIONS_MAX);
  });

  it('enforces the exact setTemplate templateId invariant in buildSetTemplatePayload', () => {
    const builtIn = buildSetTemplatePayload({
      meetingId: MEETING_1,
      summaryTemplate: 'customer',
    });
    expect(builtIn).toEqual({
      ok: true,
      payload: { meetingId: MEETING_1, summaryTemplate: 'customer' },
    });
    if (builtIn.ok) {
      expect('templateId' in builtIn.payload).toBe(false);
    }

    // Built-in MUST reject templateId.
    expect(
      buildSetTemplatePayload({
        meetingId: MEETING_1,
        summaryTemplate: 'customer',
        templateId: TEMPLATE_1,
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    // Custom MUST require valid UUID templateId.
    expect(
      buildSetTemplatePayload({
        meetingId: MEETING_1,
        summaryTemplate: 'custom',
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      buildSetTemplatePayload({
        meetingId: MEETING_1,
        summaryTemplate: 'custom',
        templateId: 'bad-id',
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      buildSetTemplatePayload({
        meetingId: MEETING_1,
        summaryTemplate: 'custom',
        templateId: `  ${TEMPLATE_1}  `,
      }),
    ).toEqual({
      ok: true,
      payload: { meetingId: MEETING_1, summaryTemplate: 'custom', templateId: TEMPLATE_1 },
    });

    expect(
      buildSetTemplatePayload({
        meetingId: 'not-a-uuid',
        summaryTemplate: 'general',
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('guards loadMeetingOrgTemplates and setMeetingSummaryTemplate for offline, viewer, non-recorder, and server errors', async () => {
    const sentCalls: Array<Record<string, unknown>> = [];
    let listCalls = 0;
    const kernelErrors: unknown[] = [];

    const client = {
      meetings: {
        template: {
          list: async () => {
            listCalls += 1;
            return {
              templates: [
                makeTemplateView({ id: TEMPLATE_1, name: 'Active Sales', archived: false }),
                makeTemplateView({ id: TEMPLATE_2, name: 'Archived Old', archived: true }),
              ],
            };
          },
        },
        setTemplate: async (payload: Record<string, unknown>) => {
          sentCalls.push(payload);
          return {
            meetingId: String(payload.meetingId),
            summaryTemplate: payload.summaryTemplate as 'general',
          };
        },
      },
    } as unknown as LudyClient;

    expect(
      canSwitchMeetingTemplate({ isRecorder: true, role: 'member', isReadOnly: false }),
    ).toBe(true);
    expect(
      canSwitchMeetingTemplate({ isRecorder: true, role: 'viewer', isReadOnly: false }),
    ).toBe(false);
    expect(
      canSwitchMeetingTemplate({ isRecorder: false, role: 'owner', isReadOnly: false }),
    ).toBe(false);
    expect(
      canSwitchMeetingTemplate({ isRecorder: true, role: 'owner', isReadOnly: true }),
    ).toBe(false);

    // Offline / viewer / non-recorder blocks never call server.
    expect(
      await loadMeetingOrgTemplates({ client, isOffline: true }, { isRecorder: true, role: 'member' }),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await loadMeetingOrgTemplates({ client }, { isRecorder: true, role: 'viewer' }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await loadMeetingOrgTemplates({ client }, { isRecorder: false, role: 'owner' }),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(listCalls).toBe(0);

    // Active recorder loads only active org templates.
    const loaded = await loadMeetingOrgTemplates({ client }, { isRecorder: true, role: 'owner' });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.map((x) => x.id)).toEqual([TEMPLATE_1]);
    }

    // setMeetingSummaryTemplate guards & valid calls.
    expect(
      await setMeetingSummaryTemplate(
        { client, isOffline: true },
        { meetingId: MEETING_1, summaryTemplate: 'briefing', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await setMeetingSummaryTemplate(
        { client },
        { meetingId: MEETING_1, summaryTemplate: 'briefing', isRecorder: true, role: 'viewer' },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await setMeetingSummaryTemplate(
        { client },
        { meetingId: MEETING_1, summaryTemplate: 'briefing', isRecorder: false, role: 'admin' },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await setMeetingSummaryTemplate(
        { client },
        { meetingId: MEETING_1, summaryTemplate: 'custom', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(sentCalls).toHaveLength(0);

    const okBuiltIn = await setMeetingSummaryTemplate(
      { client },
      { meetingId: MEETING_1, summaryTemplate: 'supplier', isRecorder: true, role: 'member' },
    );
    expect(okBuiltIn).toEqual({
      ok: true,
      value: { meetingId: MEETING_1, summaryTemplate: 'supplier' },
    });
    expect(sentCalls[0]).toEqual({ meetingId: MEETING_1, summaryTemplate: 'supplier' });
    expect('templateId' in (sentCalls[0] ?? {})).toBe(false);

    const okCustom = await setMeetingSummaryTemplate(
      { client },
      {
        meetingId: MEETING_1,
        summaryTemplate: 'custom',
        templateId: TEMPLATE_1,
        isRecorder: true,
        role: 'member',
      },
    );
    expect(okCustom).toEqual({
      ok: true,
      value: { meetingId: MEETING_1, summaryTemplate: 'custom' },
    });
    expect(sentCalls[1]).toEqual({
      meetingId: MEETING_1,
      summaryTemplate: 'custom',
      templateId: TEMPLATE_1,
    });

    // Server error mappings.
    const failingClient = (err: unknown) =>
      ({
        meetings: {
          setTemplate: async () => {
            throw err;
          },
        },
      }) as unknown as LudyClient;

    expect(
      await setMeetingSummaryTemplate(
        { client: failingClient(domainError('MINUTES_TEMPLATE_ARCHIVED', 409)) },
        {
          meetingId: MEETING_1,
          summaryTemplate: 'custom',
          templateId: TEMPLATE_2,
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: false, reason: 'minutes-template-archived', code: 'MINUTES_TEMPLATE_ARCHIVED' });

    expect(
      await setMeetingSummaryTemplate(
        { client: failingClient(domainError('MINUTES_TEMPLATE_NOT_FOUND', 404)) },
        {
          meetingId: MEETING_1,
          summaryTemplate: 'custom',
          templateId: TEMPLATE_2,
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({
      ok: false,
      reason: 'minutes-template-not-found',
      code: 'MINUTES_TEMPLATE_NOT_FOUND',
    });

    expect(
      await setMeetingSummaryTemplate(
        { client: failingClient(domainError('TEMPLATE_LOCKED', 409)) },
        { meetingId: MEETING_1, summaryTemplate: 'briefing', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'template-locked', code: 'TEMPLATE_LOCKED' });

    expect(
      await setMeetingSummaryTemplate(
        { client: failingClient(domainError('MEETING_NOT_FOUND', 404)) },
        { meetingId: MEETING_1, summaryTemplate: 'briefing', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'not-found', code: 'MEETING_NOT_FOUND' });

    const stepUpErr = domainError('STEP_UP_REQUIRED', 403);
    expect(
      await setMeetingSummaryTemplate(
        {
          client: failingClient(stepUpErr),
          onKernelError: (e) => kernelErrors.push(e),
        },
        { meetingId: MEETING_1, summaryTemplate: 'briefing', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'kernel-step-up' });
    expect(kernelErrors).toEqual([stepUpErr]);
  });
});

describe('Mobile Meetings Slice 3k visibility & readers access control', () => {
  it('resolves visibility modes, deduplicates reader entries with recorder protected, and filters addable non-viewer candidates', () => {
    expect(resolveMeetingVisibilityMode('org')).toBe('org');
    expect(resolveMeetingVisibilityMode('private')).toBe('private');
    expect(resolveMeetingVisibilityMode('attendees')).toBe('attendees');
    expect(resolveMeetingVisibilityMode(undefined)).toBe('attendees');

    expect(
      canManageMeetingReaders({ visibility: 'attendees', isRecorder: true, role: 'member' }),
    ).toBe(true);
    expect(
      canManageMeetingReaders({ visibility: 'org', isRecorder: true, role: 'owner' }),
    ).toBe(false);
    expect(
      canManageMeetingReaders({ visibility: 'private', isRecorder: true, role: 'owner' }),
    ).toBe(false);
    expect(
      canManageMeetingReaders({ visibility: 'attendees', isRecorder: false, role: 'owner' }),
    ).toBe(false);
    expect(
      canManageMeetingReaders({ visibility: 'attendees', isRecorder: true, role: 'viewer' }),
    ).toBe(false);
    expect(
      canManageMeetingReaders({
        visibility: 'attendees',
        isRecorder: true,
        role: 'member',
        isReadOnly: true,
      }),
    ).toBe(false);

    const members = makeOrgMembers();
    const entries = buildMeetingReaderEntries({
      recorderUserId: USER_RECORDER,
      readers: [USER_RECORDER.toUpperCase(), USER_MEMBER_1, USER_MEMBER_1.toUpperCase(), 'bad-id'],
      members,
      unknownMemberLabel: 'Thành viên cuộc họp',
      canRemoveNonRecorder: true,
    });

    expect(entries).toEqual([
      {
        userId: USER_RECORDER,
        displayName: 'An Nguyen',
        isRecorder: true,
        canRemove: false,
      },
      {
        userId: USER_MEMBER_1,
        displayName: 'Binh Tran',
        isRecorder: false,
        canRemove: true,
      },
    ]);

    const readOnlyEntries = buildMeetingReaderEntries({
      recorderUserId: USER_RECORDER,
      readers: [USER_MEMBER_1],
      members,
      unknownMemberLabel: 'Meeting member',
      canRemoveNonRecorder: false,
    });
    expect(readOnlyEntries.every((e) => e.canRemove === false)).toBe(true);

    // Addable candidates exclude recorder, existing readers, and viewers; fallback to email when displayName is null.
    const candidates = listAddableReaderCandidates({
      recorderUserId: USER_RECORDER,
      readers: [USER_MEMBER_1],
      members,
      unknownMemberLabel: 'Meeting member',
    });
    expect(candidates).toEqual([
      {
        userId: USER_MEMBER_2,
        displayName: 'chi@example.test',
        role: 'admin',
      },
    ]);
  });

  it('guards addMeetingReader and removeMeetingReader including recorder self-removal protection', async () => {
    const addedCalls: Array<{ meetingId: string; userId: string }> = [];
    const removedCalls: Array<{ meetingId: string; userId: string }> = [];

    const client = {
      meetings: {
        readers: {
          add: async (input: { meetingId: string; userId: string }) => {
            addedCalls.push(input);
            return input;
          },
          remove: async (input: { meetingId: string; userId: string }) => {
            removedCalls.push(input);
            return input;
          },
        },
      },
    } as unknown as LudyClient;

    // Add guards.
    expect(
      await addMeetingReader(
        { client, isOffline: true },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_2,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await addMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_2,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'viewer',
        },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await addMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_2,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: false,
          role: 'owner',
        },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await addMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_2,
          visibility: 'org',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: false, reason: 'not-attendees-visibility' });
    expect(
      await addMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_1,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          existingReaders: [USER_MEMBER_1.toUpperCase()],
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: false, reason: 'reader-already-added' });
    expect(
      await addMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_RECORDER,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: false, reason: 'reader-already-added' });
    expect(addedCalls).toHaveLength(0);

    // Valid add.
    expect(
      await addMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_2,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          existingReaders: [USER_MEMBER_1],
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: true, value: { meetingId: MEETING_1, userId: USER_MEMBER_2 } });
    expect(addedCalls).toEqual([{ meetingId: MEETING_1, userId: USER_MEMBER_2 }]);

    // Server INVALID_READER maps to reader-ineligible.
    const invalidReaderClient = {
      meetings: {
        readers: {
          add: async () => {
            throw domainError('INVALID_READER', 400);
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await addMeetingReader(
        { client: invalidReaderClient },
        {
          meetingId: MEETING_1,
          userId: USER_VIEWER,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: false, reason: 'reader-ineligible', code: 'INVALID_READER' });

    // Remove guards: unconfirmed, recorder self-removal, non-attendees, viewer, non-recorder.
    expect(
      await removeMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_1,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
          confirmed: false,
        },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      await removeMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_RECORDER.toUpperCase(),
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
          confirmed: true,
        },
      ),
    ).toEqual({ ok: false, reason: 'cannot-remove-recorder' });

    expect(
      await removeMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_1,
          visibility: 'private',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
          confirmed: true,
        },
      ),
    ).toEqual({ ok: false, reason: 'not-attendees-visibility' });
    expect(removedCalls).toHaveLength(0);

    // Valid confirmed non-recorder remove.
    expect(
      await removeMeetingReader(
        { client },
        {
          meetingId: MEETING_1,
          userId: USER_MEMBER_1,
          visibility: 'attendees',
          recorderUserId: USER_RECORDER,
          isRecorder: true,
          role: 'member',
          confirmed: true,
        },
      ),
    ).toEqual({ ok: true, value: { meetingId: MEETING_1, userId: USER_MEMBER_1 } });
    expect(removedCalls).toEqual([{ meetingId: MEETING_1, userId: USER_MEMBER_1 }]);

    // loadMeetingOrgMembers preserves default non-recorder block while allowing opt-in attendees lookup for non-viewers.
    const orgClient = {
      org: { get: async () => ({ members: makeOrgMembers() }) },
    } as unknown as LudyClient;
    expect(await loadMeetingOrgMembers({ client: orgClient }, { role: 'member', isRecorder: false })).toEqual([]);
    expect(
      await loadMeetingOrgMembers(
        { client: orgClient },
        { role: 'member', isRecorder: false, includeNonRecorder: true },
      ),
    ).toHaveLength(4);
    expect(
      await loadMeetingOrgMembers(
        { client: orgClient },
        { role: 'viewer', isRecorder: false, includeNonRecorder: true },
      ),
    ).toEqual([]);
  });
});

describe('Mobile Meetings Slice 3k safe meeting delete & cache eviction', () => {
  it('enforces recorder-only, non-viewer, confirmation, and error handling without ever calling ownerDelete', async () => {
    const deleteCalls: string[] = [];
    let ownerDeleteCalls = 0;
    const kernelErrors: unknown[] = [];

    const client = {
      meetings: {
        delete: async (input: { meetingId: string }) => {
          deleteCalls.push(input.meetingId);
          return { meetingId: input.meetingId, shredded: true };
        },
        ownerDelete: async () => {
          ownerDeleteCalls += 1;
          return { meetingId: MEETING_1, shredded: true };
        },
      },
    } as unknown as LudyClient;

    expect(canDeleteMeeting({ isRecorder: true, role: 'member' })).toBe(true);
    expect(canDeleteMeeting({ isRecorder: false, role: 'owner' })).toBe(false);
    expect(canDeleteMeeting({ isRecorder: true, role: 'viewer' })).toBe(false);
    expect(canDeleteMeeting({ isRecorder: true, role: 'owner', isReadOnly: true })).toBe(false);
    expect(canDeleteMeeting({ isRecorder: true, role: 'owner', accessRevoked: true })).toBe(false);

    expect(
      await deleteMeeting(
        { client, isOffline: true },
        { meetingId: MEETING_1, isRecorder: true, role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await deleteMeeting(
        { client },
        { meetingId: MEETING_1, isRecorder: true, role: 'viewer', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await deleteMeeting(
        { client },
        { meetingId: MEETING_1, isRecorder: false, role: 'owner', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await deleteMeeting(
        { client },
        { meetingId: MEETING_1, isRecorder: true, role: 'member', confirmed: false },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      await deleteMeeting(
        { client },
        { meetingId: 'not-a-uuid', isRecorder: true, role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(deleteCalls).toEqual([]);

    expect(
      await deleteMeeting(
        { client },
        { meetingId: MEETING_1, isRecorder: true, role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: true, value: { meetingId: MEETING_1, shredded: true } });
    expect(deleteCalls).toEqual([MEETING_1]);
    expect(ownerDeleteCalls).toBe(0);

    // Step-up and auth errors forward to onKernelError.
    const mfaErr = domainError('MFA_REQUIRED', 403);
    const mfaClient = {
      meetings: {
        delete: async () => {
          throw mfaErr;
        },
      },
    } as unknown as LudyClient;
    expect(
      await deleteMeeting(
        { client: mfaClient, onKernelError: (e) => kernelErrors.push(e) },
        { meetingId: MEETING_1, isRecorder: true, role: 'owner', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'kernel-step-up' });
    expect(kernelErrors).toEqual([mfaErr]);

    const notFoundClient = {
      meetings: {
        delete: async () => {
          throw domainError('MEETING_NOT_FOUND', 404);
        },
      },
    } as unknown as LudyClient;
    expect(
      await deleteMeeting(
        { client: notFoundClient },
        { meetingId: MEETING_1, isRecorder: true, role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'not-found', code: 'MEETING_NOT_FOUND' });
  });

  it('evicts the deleted meeting from org-scoped offline cache and TanStack Query caches without touching siblings or other orgs', async () => {
    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const m1 = makeMeetingListItem(MEETING_1, 'Cuộc họp nháp cần xóa');
    const m2 = makeMeetingListItem(MEETING_2, 'Cuộc họp giữ lại');

    await cache.upsertList({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_RECORDER,
      savedAt: NOW,
      items: [m1, m2],
    });
    await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_RECORDER,
      savedAt: NOW + 1000,
      meeting: makeMeetingDetail(m1),
      results: null,
    });
    await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_RECORDER,
      savedAt: NOW + 2000,
      meeting: makeMeetingDetail(m2),
      results: null,
    });

    // Evict with uppercase UUID to verify case-insensitive snapshot eviction.
    await cache.evictMeeting({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_RECORDER,
      meetingId: MEETING_1.toUpperCase(),
    });

    const loaded = await cache.load(SERVER, ORG_A, USER_RECORDER);
    expect(loaded?.meetings.map((m) => m.id)).toEqual([MEETING_2]);
    expect(loaded?.details[MEETING_1]).toBeUndefined();
    expect(loaded?.details[MEETING_2]?.meeting.title).toBe('Cuộc họp giữ lại');

    expect(evictMeetingFromSnapshot(null, MEETING_1)).toBeNull();

    // Verify TanStack Query eviction.
    const qc = new QueryClient();
    qc.setQueryData(['meetings', 'detail', SERVER, ORG_A, USER_RECORDER, MEETING_1], { ok: 1 });
    qc.setQueryData(['meetings', 'transcript', SERVER, ORG_A, USER_RECORDER, MEETING_1], { ok: 1 });
    qc.setQueryData(['meetings', 'summary-status', SERVER, ORG_A, USER_RECORDER, MEETING_1], { ok: 1 });
    qc.setQueryData(['meetings', 'minutes-link', SERVER, ORG_A, USER_RECORDER, MEETING_1], { ok: 1 });
    qc.setQueryData(['meetings', 'list', SERVER, ORG_A, USER_RECORDER], { pages: [] });
    qc.setQueryData(['meetings', 'open-actions', SERVER, ORG_A, USER_RECORDER], { pages: [] });
    qc.setQueryData(['meetings', 'prep', SERVER, ORG_A, USER_RECORDER], { items: [] });
    qc.setQueryData(['meetings', 'agenda', SERVER, ORG_A, USER_RECORDER], { events: [] });
    // Sibling meeting in same org and another org / server must stay untouched.
    qc.setQueryData(['meetings', 'detail', SERVER, ORG_A, USER_RECORDER, MEETING_2], { keep: true });
    qc.setQueryData(['meetings', 'list', SERVER, ORG_B, USER_RECORDER], { keep: 'orgB' });
    qc.setQueryData(['meetings', 'detail', OTHER_SERVER, ORG_A, USER_RECORDER, MEETING_1], {
      keep: 'otherServer',
    });

    evictDeletedMeetingQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      meetingId: MEETING_1.toUpperCase(),
    });

    expect(qc.getQueryData(['meetings', 'detail', SERVER, ORG_A, USER_RECORDER, MEETING_1])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'transcript', SERVER, ORG_A, USER_RECORDER, MEETING_1])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'summary-status', SERVER, ORG_A, USER_RECORDER, MEETING_1])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'minutes-link', SERVER, ORG_A, USER_RECORDER, MEETING_1])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'list', SERVER, ORG_A, USER_RECORDER])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'open-actions', SERVER, ORG_A, USER_RECORDER])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'prep', SERVER, ORG_A, USER_RECORDER])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'agenda', SERVER, ORG_A, USER_RECORDER])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'detail', SERVER, ORG_A, USER_RECORDER, MEETING_2])).toEqual({
      keep: true,
    });
    expect(qc.getQueryData(['meetings', 'list', SERVER, ORG_B, USER_RECORDER])).toEqual({
      keep: 'orgB',
    });
    expect(
      qc.getQueryData(['meetings', 'detail', OTHER_SERVER, ORG_A, USER_RECORDER, MEETING_1]),
    ).toEqual({ keep: 'otherServer' });
  });
});

describe('Mobile Meetings Slice 3k contract sync, i18n parity, and UI hygiene/a11y', () => {
  it('matches @ludy/kernel-contract schemas for setTemplate, template.list, readers.add/remove, and delete', async () => {
    const contract = await loadContract();

    expect([...BUILT_IN_SUMMARY_TEMPLATES]).toEqual([...contract.MEETING_SUMMARY_TEMPLATES]);
    expect(TEMPLATES_ACTIVE_MAX).toBe(contract.TEMPLATES_ACTIVE_MAX);
    expect(contract.zMinutesTemplateList.safeParse({}).success).toBe(true);

    const builtIn = buildSetTemplatePayload({ meetingId: MEETING_1, summaryTemplate: 'one_on_one' });
    expect(builtIn.ok).toBe(true);
    if (builtIn.ok) {
      expect(contract.zMeetingTemplateSet.safeParse(builtIn.payload).success).toBe(true);
    }

    const custom = buildSetTemplatePayload({
      meetingId: MEETING_1,
      summaryTemplate: 'custom',
      templateId: TEMPLATE_1,
    });
    expect(custom.ok).toBe(true);
    if (custom.ok) {
      expect(contract.zMeetingTemplateSet.safeParse(custom.payload).success).toBe(true);
    }

    expect(
      contract.zMeetingTemplateSet.safeParse({
        meetingId: MEETING_1,
        summaryTemplate: 'custom',
      }).success,
    ).toBe(false);
    expect(
      contract.zMeetingTemplateSet.safeParse({
        meetingId: MEETING_1,
        summaryTemplate: 'general',
        templateId: TEMPLATE_1,
      }).success,
    ).toBe(false);

    expect(
      contract.zMeetingReaderAdd.safeParse({ meetingId: MEETING_1, userId: USER_MEMBER_2 }).success,
    ).toBe(true);
    expect(
      contract.zMeetingReaderRemove.safeParse({ meetingId: MEETING_1, userId: USER_MEMBER_1 })
        .success,
    ).toBe(true);
    expect(contract.zMeetingRef.safeParse({ meetingId: MEETING_1 }).success).toBe(true);
  });

  it('maps every new failure reason to non-empty VI and EN copy without em/en dashes', () => {
    const newReasons = [
      'minutes-template-not-found',
      'minutes-template-archived',
      'template-locked',
      'reader-ineligible',
      'reader-already-added',
      'cannot-remove-recorder',
      'not-attendees-visibility',
    ] as const;

    for (const reason of newReasons) {
      const key = safeMeetingErrorKey(reason);
      expect(MESSAGES.vi[key].trim().length, `vi:${key}`).toBeGreaterThan(0);
      expect(MESSAGES.en[key].trim().length, `en:${key}`).toBeGreaterThan(0);
      expect(MESSAGES.vi[key], `vi:${key}`).not.toMatch(/[—–]/);
      expect(MESSAGES.en[key], `en:${key}`).not.toMatch(/[—–]/);
    }
  });

  it('verifies MeetingSettingsCard source hygiene, SPDX header, Alert confirmations, accessibility, and no ownerDelete', () => {
    const source = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingSettingsCard.tsx'),
      'utf8',
    );
    expect(source.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(source).not.toMatch(/[—–]/);
    expect(source).not.toContain('ownerDelete');
    expect(source).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    expect(source).toContain('Alert.alert(');
    expect(source).toContain('minHeight: 48');
    expect(source).toContain('accessibilityRole="button"');
    expect(source).toContain('accessibilityLabel={');
    expect(source).toContain('accessibilityState={{');
    expect(source).toContain('isSameTenantEpoch(');
    expect(source).not.toMatch(/Hỏi (Ly|Uy|Dy|My|Ty)/);
  });
});
