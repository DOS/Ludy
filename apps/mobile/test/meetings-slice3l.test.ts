// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit tests for Mobile Meetings Slice 3l (#9610, Refs #4889):
// post-meeting entity linking (Customer/Party, Deal, Project), disabled-module fallbacks,
// Vy's tainted contact/deal link proposals requiring explicit human confirmation,
// plain-text meeting labels with contract-aligned validation and list cache sync,
// contract schema alignment, bilingual i18n parity, and UI source hygiene/accessibility checks.
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  addMeetingLabel,
  addMeetingLink,
  loadMeetingLabels,
  loadMeetingLinkableProjects,
  loadMeetingLinks,
  loadMeetingLinkSuggestions,
  loadMeetingPartyDeals,
  removeMeetingLabel,
  removeMeetingLink,
  searchMeetingParties,
} from '../src/screens/meetings/actions.ts';
import {
  buildMeetingLinkAddPayload,
  buildMeetingLinkRemovePayload,
  canManageMeetingLabels,
  canManageMeetingLinks,
  canRequestVyLinkSuggestions,
  canViewMeetingLabels,
  canViewMeetingLinks,
  cleanMeetingLabelText,
  collectKnownOrgLabels,
  evictDeletedMeetingQueries,
  filterAddablePartyChoices,
  filterAddableProjectChoices,
  filterVisibleLinkSuggestions,
  hasDuplicateMeetingLabel,
  MAX_DEAL_LOOKUP_PARTIES,
  MEETING_ADDABLE_LINK_KINDS,
  MEETING_LABEL_LENGTH_MAX,
  MEETING_LABELS_MAX,
  MEETING_LINK_KINDS,
  MEETING_LINK_SUGGEST_MAX,
  MEETING_LINK_TARGETS_MAX,
  meetingLabelKey,
  meetingLabelProblemKey,
  meetingLinkKindLabelKey,
  normalizeResolvedMeetingLinks,
  PARTY_SEARCH_LIMIT,
  resolveVyLinkSuggestionsAvailability,
  safeMeetingErrorKey,
  suggestionDismissKey,
  updateMeetingLabelsInCaches,
  validateMeetingLabel,
  type MeetingLabelItem,
  type MeetingLink,
  type MeetingLinkSuggested,
  type MeetingListItem,
  type ResolvedMeetingLink,
} from '../src/screens/meetings/model.ts';
import { SERVER } from './helpers.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_RECORDER = '00000000-0000-4000-8000-000000000101';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const PARTY_1 = '00000000-0000-4000-8000-000000000301';
const PARTY_2 = '00000000-0000-4000-8000-000000000302';
const DEAL_1 = '00000000-0000-4000-8000-000000000401';
const DEAL_2 = '00000000-0000-4000-8000-000000000402';
const PROJECT_1 = '00000000-0000-4000-8000-000000000501';
const PROJECT_2 = '00000000-0000-4000-8000-000000000502';
const EVENT_1 = '00000000-0000-4000-8000-000000000601';
const LINK_1 = '00000000-0000-4000-8000-000000000701';
const LINK_2 = '00000000-0000-4000-8000-000000000702';
const LINK_3 = '00000000-0000-4000-8000-000000000703';
const LINK_4 = '00000000-0000-4000-8000-000000000704';
const LABEL_1 = '00000000-0000-4000-8000-000000000801';
const LABEL_2 = '00000000-0000-4000-8000-000000000802';

interface SafeParseResult {
  success: boolean;
}
interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}
interface ContractExports {
  MEETING_LINK_KINDS: readonly string[];
  MEETING_LINK_SUGGEST_MAX: number;
  MEETING_LINK_TARGETS_MAX: number;
  PARTY_SEARCH_LIMIT: number;
  MEETING_LABELS_MAX: number;
  MEETING_LABEL_LENGTH_MAX: number;
  cleanLabelText: (text: string) => string;
  labelKey: (text: string) => string;
  labelProblem: (text: string) => string | null;
  zMeetingLinkAdd: ContractSchema;
  zMeetingLinkRemove: ContractSchema;
  zMeetingRef: ContractSchema;
  zPartySearchQuery: ContractSchema;
  zPartyDealsQuery: ContractSchema;
  zDealRef: ContractSchema;
  zProjectListInput: ContractSchema;
  zLabelAdd: ContractSchema;
  zLabelRemove: ContractSchema;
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

function domainError(code: string, status: number, message = code): Error {
  return Object.assign(new Error(message), { code, status });
}

function makeLink(over: Partial<MeetingLink> & Pick<MeetingLink, 'id' | 'kind' | 'targetId'>): MeetingLink {
  return {
    meetingId: MEETING_1,
    label: null,
    createdBy: USER_RECORDER,
    createdAt: '2026-12-15T08:00:00.000Z',
    ...over,
  };
}

function makeMeetingListItem(id: string, title: string, labels: string[] = []): MeetingListItem {
  return {
    id,
    title,
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: USER_RECORDER,
    startedAt: '2026-12-15T08:00:00.000Z',
    endedAt: '2026-12-15T08:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-15',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 1,
    createdAt: '2026-12-15T07:55:00.000Z',
    updatedAt: '2026-12-15T08:35:00.000Z',
    labels,
  };
}

describe('Mobile Meetings Slice 3l: entity links list, resolution, add, and remove', () => {
  it('enforces link view/manage guards and payload validation', () => {
    expect(canViewMeetingLinks({ role: 'member' })).toBe(true);
    expect(canViewMeetingLinks({ role: 'owner' })).toBe(true);
    expect(canViewMeetingLinks({ role: 'viewer' })).toBe(false);

    expect(canManageMeetingLinks({ isRecorder: true, role: 'member' })).toBe(true);
    expect(canManageMeetingLinks({ isRecorder: false, role: 'owner' })).toBe(false);
    expect(canManageMeetingLinks({ isRecorder: true, role: 'viewer' })).toBe(false);
    expect(canManageMeetingLinks({ isRecorder: true, role: 'member', isReadOnly: true })).toBe(false);

    expect(buildMeetingLinkAddPayload({ meetingId: MEETING_1, kind: 'party', targetId: PARTY_1 })).toEqual({
      ok: true,
      payload: { meetingId: MEETING_1, kind: 'party', targetId: PARTY_1 },
    });
    expect(
      buildMeetingLinkAddPayload({ meetingId: MEETING_1, kind: 'calendar_event', targetId: EVENT_1 }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(buildMeetingLinkAddPayload({ meetingId: 'bad', kind: 'deal', targetId: DEAL_1 })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(buildMeetingLinkRemovePayload({ meetingId: MEETING_1, linkId: LINK_1 })).toEqual({
      ok: true,
      payload: { meetingId: MEETING_1, linkId: LINK_1 },
    });
    expect(buildMeetingLinkRemovePayload({ meetingId: MEETING_1, linkId: 'bad' })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(meetingLinkKindLabelKey('party')).toBe('meetings.detail.links.kind.party');
    expect(meetingLinkKindLabelKey('deal')).toBe('meetings.detail.links.kind.deal');
    expect(meetingLinkKindLabelKey('project')).toBe('meetings.detail.links.kind.project');
    expect(meetingLinkKindLabelKey('calendar_event')).toBe('meetings.detail.links.kind.calendarEvent');
  });

  it('loads links and resolves Deal and Project display names with ordering (party -> deal -> project -> calendar_event)', async () => {
    const client = {
      meetings: {
        links: {
          list: async () => [
            makeLink({ id: LINK_4, kind: 'calendar_event', targetId: EVENT_1, label: 'Kickoff Call' }),
            makeLink({ id: LINK_3, kind: 'project', targetId: PROJECT_1, label: null }),
            makeLink({ id: LINK_2, kind: 'deal', targetId: DEAL_1, label: null }),
            makeLink({ id: LINK_1, kind: 'party', targetId: PARTY_1, label: 'Công ty Hoa Sen' }),
          ],
        },
      },
      crm: {
        deals: {
          get: async ({ dealId }: { dealId: string }) => {
            expect(dealId).toBe(DEAL_1);
            return { id: DEAL_1, title: 'Gói Enterprise 2026', partyName: 'Công ty Hoa Sen' };
          },
        },
      },
      projects: {
        get: async ({ id }: { id: string }) => {
          expect(id).toBe(PROJECT_1);
          return { id: PROJECT_1, name: 'Triển khai Website mới' };
        },
      },
    } as unknown as LudyClient;

    const res = await loadMeetingLinks({ client }, { meetingId: MEETING_1, role: 'member' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.crmUnavailable).toBe(false);
      expect(res.value.projectsUnavailable).toBe(false);
      expect(res.value.links.map((l) => [l.kind, l.displayName])).toEqual([
        ['party', 'Công ty Hoa Sen'],
        ['deal', 'Gói Enterprise 2026 (Công ty Hoa Sen)'],
        ['project', 'Triển khai Website mới'],
        ['calendar_event', 'Kickoff Call'],
      ]);
    }
  });

  it('degrades gracefully when CRM or Projects module is disabled (MODULE_OFF / NOT_FOUND / FORBIDDEN) without failing links list or calling onKernelError', async () => {
    let kernelErrors = 0;
    const client = {
      meetings: {
        links: {
          list: async () => [
            makeLink({ id: LINK_1, kind: 'party', targetId: PARTY_1, label: 'Công ty An Khang' }),
            makeLink({ id: LINK_2, kind: 'deal', targetId: DEAL_1, label: null }),
            makeLink({ id: LINK_3, kind: 'project', targetId: PROJECT_1, label: null }),
          ],
        },
      },
      crm: {
        deals: {
          get: async () => {
            throw domainError('MODULE_OFF', 404, 'Mô-đun CRM đang tắt');
          },
        },
      },
      projects: {
        get: async () => {
          throw domainError('NOT_FOUND', 404, 'Mô-đun Dự án chưa được bật');
        },
      },
    } as unknown as LudyClient;

    const res = await loadMeetingLinks(
      {
        client,
        onKernelError: () => {
          kernelErrors += 1;
        },
      },
      { meetingId: MEETING_1, role: 'member' },
    );
    expect(kernelErrors).toBe(0);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.crmUnavailable).toBe(true);
      expect(res.value.projectsUnavailable).toBe(true);
      expect(res.value.links.find((l) => l.kind === 'party')?.displayName).toBe('Công ty An Khang');
      expect(res.value.links.find((l) => l.kind === 'deal')?.displayName).toBeNull();
      expect(res.value.links.find((l) => l.kind === 'project')?.displayName).toBeNull();
    }
  });

  it('blocks viewers and offline mode before hitting RPC, and forwards step-up/auth errors to onKernelError', async () => {
    let called = 0;
    const client = {
      meetings: {
        links: {
          list: async () => {
            called += 1;
            return [];
          },
          add: async () => {
            called += 1;
            throw new Error('should not call');
          },
          remove: async () => {
            called += 1;
            throw new Error('should not call');
          },
        },
      },
    } as unknown as LudyClient;

    expect(await loadMeetingLinks({ client }, { meetingId: MEETING_1, role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(
      await loadMeetingLinks({ client, isOffline: true }, { meetingId: MEETING_1, role: 'member' }),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await addMeetingLink(
        { client },
        { meetingId: MEETING_1, kind: 'party', targetId: PARTY_1, isRecorder: false, role: 'owner' },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await addMeetingLink(
        { client },
        { meetingId: MEETING_1, kind: 'party', targetId: PARTY_1, isRecorder: true, role: 'viewer' },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await removeMeetingLink(
        { client },
        { meetingId: MEETING_1, linkId: LINK_1, isRecorder: true, role: 'member', confirmed: false },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(called).toBe(0);

    let forwarded = 0;
    const stepUpClient = {
      meetings: {
        links: {
          add: async () => {
            throw domainError('STEP_UP_REQUIRED', 403);
          },
        },
      },
    } as unknown as LudyClient;
    const stepUpRes = await addMeetingLink(
      {
        client: stepUpClient,
        onKernelError: () => {
          forwarded += 1;
        },
      },
      { meetingId: MEETING_1, kind: 'party', targetId: PARTY_1, isRecorder: true, role: 'member' },
    );
    expect(stepUpRes).toEqual({ ok: false, reason: 'kernel-step-up' });
    expect(forwarded).toBe(1);
  });

  it('maps specific link error codes without misclassifying LINK_NOT_FOUND or LINK_TARGET_NOT_FOUND as meeting not-found', async () => {
    const cases: Array<[string, number, string]> = [
      ['MEETING_HAS_DEAL', 409, 'meeting-has-deal'],
      ['MEETING_HAS_PROJECT', 409, 'meeting-has-project'],
      ['DEAL_LINK_UNAVAILABLE', 400, 'deal-link-unavailable'],
      ['PROJECT_LINK_UNAVAILABLE', 400, 'project-link-unavailable'],
      ['LINK_TARGET_NOT_FOUND', 404, 'link-target-not-found'],
      ['MEETING_NOT_FOUND', 404, 'not-found'],
    ];

    for (const [code, status, expectedReason] of cases) {
      const client = {
        meetings: {
          links: {
            add: async () => {
              throw domainError(code, status);
            },
          },
        },
      } as unknown as LudyClient;
      const res = await addMeetingLink(
        { client },
        { meetingId: MEETING_1, kind: 'deal', targetId: DEAL_1, isRecorder: true, role: 'member' },
      );
      expect(res).toEqual({ ok: false, reason: expectedReason, code });
    }

    const linkGoneClient = {
      meetings: {
        links: {
          remove: async () => {
            throw domainError('LINK_NOT_FOUND', 404);
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await removeMeetingLink(
        { client: linkGoneClient },
        { meetingId: MEETING_1, linkId: LINK_1, isRecorder: true, role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'link-not-found', code: 'LINK_NOT_FOUND' });
  });

  it('handles party search, bounded deal lookup, project listing, and disabled optional modules cleanly', async () => {
    let searchCalls = 0;
    const partyCalls: string[] = [];
    const client = {
      crm: {
        parties: {
          search: async ({ q, limit }: { q: string; limit?: number }) => {
            searchCalls += 1;
            expect(q).toBe('Hoa Sen');
            expect(limit).toBe(10);
            return [{ id: PARTY_1, name: 'Công ty Hoa Sen', kind: 'organization', taxCode: '0312345678' }];
          },
        },
        deals: {
          byParty: async ({ partyId }: { partyId: string }) => {
            partyCalls.push(partyId);
            return [
              { id: DEAL_1, title: 'Gói Pro', partyId, partyName: 'Công ty Hoa Sen', stageKind: 'open' },
            ];
          },
        },
      },
      projects: {
        list: async ({ status }: { status?: string[] }) => {
          expect(status).toEqual(['active', 'on_hold']);
          return {
            projects: [
              { id: PROJECT_1, name: 'Dự án Website', status: 'active' },
              { id: PROJECT_2, name: 'Dự án Mobile', status: 'on_hold' },
            ],
            canWrite: true,
            truncated: false,
          };
        },
      },
    } as unknown as LudyClient;

    // Short query (< 2 chars) returns empty without network call.
    const shortRes = await searchMeetingParties(
      { client },
      { query: 'a', isRecorder: true, role: 'member' },
    );
    expect(shortRes).toEqual({ ok: true, value: [] });
    expect(searchCalls).toBe(0);

    const searchRes = await searchMeetingParties(
      { client },
      { query: '  Hoa\u0000 Sen  ', isRecorder: true, role: 'member' },
    );
    expect(searchRes.ok).toBe(true);
    expect(searchCalls).toBe(1);

    // Bounded deal lookup: passing 7 distinct UUIDs caps at MAX_DEAL_LOOKUP_PARTIES (5).
    const manyParties = Array.from(
      { length: 7 },
      (_, idx) => `00000000-0000-4000-8000-00000000090${idx + 1}`,
    );
    const dealsRes = await loadMeetingPartyDeals(
      { client },
      { partyIds: manyParties, isRecorder: true, role: 'member' },
    );
    expect(dealsRes.ok).toBe(true);
    expect(partyCalls.length).toBe(MAX_DEAL_LOOKUP_PARTIES);
    if (dealsRes.ok) {
      expect(dealsRes.value).toHaveLength(1);
    }

    const projectsRes = await loadMeetingLinkableProjects(
      { client },
      { isRecorder: true, role: 'member' },
    );
    expect(projectsRes.ok).toBe(true);
    if (projectsRes.ok) {
      expect(projectsRes.value.map((p) => p.id)).toEqual([PROJECT_1, PROJECT_2]);
      expect(
        filterAddableProjectChoices({
          projects: projectsRes.value,
          query: 'mobile',
          existingProjectId: PROJECT_1,
        }).map((p) => p.id),
      ).toEqual([PROJECT_2]);
    }

    expect(
      filterAddablePartyChoices({
        candidates: [
          { id: PARTY_1, name: 'Hoa Sen' },
          { id: PARTY_2, name: 'An Khang' },
        ],
        existingLinks: [{ kind: 'party', targetId: PARTY_1 }],
      }).map((p) => p.id),
    ).toEqual([PARTY_2]);

    // Disabled CRM / Projects modules map to module-disabled reasons without calling onKernelError.
    let kernelErr = 0;
    const disabledClient = {
      crm: {
        parties: {
          search: async () => {
            throw domainError('MODULE_DISABLED', 404);
          },
        },
        deals: {
          byParty: async () => {
            throw domainError('FORBIDDEN', 403);
          },
        },
      },
      projects: {
        list: async () => {
          throw domainError('MODULE_OFF', 404);
        },
      },
    } as unknown as LudyClient;
    expect(
      await searchMeetingParties(
        { client: disabledClient, onKernelError: () => { kernelErr += 1; } },
        { query: 'Hoa', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'crm-module-disabled', code: 'MODULE_DISABLED' });
    expect(
      await loadMeetingPartyDeals(
        { client: disabledClient, onKernelError: () => { kernelErr += 1; } },
        { partyIds: [PARTY_1], isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'crm-module-disabled', code: 'FORBIDDEN' });
    expect(
      await loadMeetingLinkableProjects(
        { client: disabledClient, onKernelError: () => { kernelErr += 1; } },
        { isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'projects-module-disabled', code: 'MODULE_OFF' });
    expect(kernelErr).toBe(0);
  });
});

describe('Mobile Meetings Slice 3l: Vy tainted link suggestions and explicit human confirmation', () => {
  it('computes availability cleanly across recorder, AI-off, no-transcript, offline, non-recorder, and viewer states', () => {
    expect(
      resolveVyLinkSuggestionsAvailability({
        isRecorder: true,
        role: 'member',
        hasTranscript: true,
        aiEnabled: true,
      }),
    ).toBe('available');
    expect(
      canRequestVyLinkSuggestions({
        isRecorder: true,
        role: 'member',
        hasTranscript: true,
        aiEnabled: true,
      }),
    ).toBe(true);
    // Server meetings.link.suggest runs deterministically (ai: 'off') and matches calendar invitees even without a transcript.
    expect(
      resolveVyLinkSuggestionsAvailability({
        isRecorder: true,
        role: 'member',
        hasTranscript: true,
        aiEnabled: false,
      }),
    ).toBe('available');
    expect(
      resolveVyLinkSuggestionsAvailability({
        isRecorder: true,
        role: 'member',
        hasTranscript: false,
        aiEnabled: true,
      }),
    ).toBe('available');
    expect(
      resolveVyLinkSuggestionsAvailability({
        isRecorder: true,
        role: 'member',
        hasTranscript: true,
        aiEnabled: true,
        isReadOnly: true,
      }),
    ).toBe('offline');
    expect(
      resolveVyLinkSuggestionsAvailability({
        isRecorder: false,
        role: 'owner',
        hasTranscript: true,
        aiEnabled: true,
      }),
    ).toBe('hidden');
    expect(
      resolveVyLinkSuggestionsAvailability({
        isRecorder: true,
        role: 'viewer',
        hasTranscript: true,
        aiEnabled: true,
      }),
    ).toBe('hidden');
  });

  it('loads deterministic tainted proposals even with AI off or no transcript, enforces role/offline guards, and never auto-links suggestions', async () => {
    let suggestCalls = 0;
    let addCalls = 0;
    const suggestedPayload: MeetingLinkSuggested = {
      tainted: true,
      ai: 'off',
      parties: [
        { partyId: PARTY_1, name: 'Công ty Hoa Sen', mentions: 3, invited: true },
        { partyId: PARTY_2, name: 'Công ty An Khang', mentions: 1, invited: false },
      ],
      deals: [
        { dealId: DEAL_1, title: 'Gói Pro', partyId: PARTY_1, partyName: 'Công ty Hoa Sen', invited: true },
        { dealId: DEAL_2, title: 'Gói Starter', partyId: PARTY_2, partyName: 'Công ty An Khang', invited: false },
      ],
    };

    const client = {
      meetings: {
        links: {
          suggest: async () => {
            suggestCalls += 1;
            return suggestedPayload;
          },
          add: async (payload: { meetingId: string; kind: 'party' | 'deal' | 'project'; targetId: string }) => {
            addCalls += 1;
            return makeLink({ id: LINK_1, kind: payload.kind, targetId: payload.targetId });
          },
        },
      },
    } as unknown as LudyClient;

    // Viewer, non-recorder, and offline are blocked before RPC.
    expect(
      await loadMeetingLinkSuggestions(
        { client },
        { meetingId: MEETING_1, isRecorder: true, role: 'viewer' },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await loadMeetingLinkSuggestions(
        { client },
        { meetingId: MEETING_1, isRecorder: false, role: 'owner' },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await loadMeetingLinkSuggestions(
        { client, isOffline: true },
        { meetingId: MEETING_1, isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(suggestCalls).toBe(0);
    expect(addCalls).toBe(0);

    // Deterministic matching works with AI off and without a transcript (calendar invitees), NEVER auto-adds!
    const aiOffRes = await loadMeetingLinkSuggestions(
      { client },
      { meetingId: MEETING_1, isRecorder: true, role: 'member', hasTranscript: false, aiEnabled: false },
    );
    expect(aiOffRes.ok).toBe(true);
    expect(suggestCalls).toBe(1);
    expect(addCalls).toBe(0);

    const liveRes = await loadMeetingLinkSuggestions(
      { client },
      { meetingId: MEETING_1, isRecorder: true, role: 'member', hasTranscript: true, aiEnabled: true },
    );
    expect(liveRes.ok).toBe(true);
    expect(suggestCalls).toBe(2);
    expect(addCalls).toBe(0);

    if (liveRes.ok) {
      expect(liveRes.value.tainted).toBe(true);
      const dismissed = new Set([suggestionDismissKey('party', PARTY_2)]);
      const visibleBeforeDeal = filterVisibleLinkSuggestions({
        suggested: liveRes.value,
        existingLinks: [{ kind: 'party', targetId: PARTY_1 }],
        dismissedKeys: dismissed,
      });
      expect(visibleBeforeDeal?.parties).toEqual([]);
      expect(visibleBeforeDeal?.deals.map((d) => d.dealId)).toEqual([DEAL_1, DEAL_2]);

      // Once a deal is linked, deal suggestions disappear automatically.
      const visibleAfterDeal = filterVisibleLinkSuggestions({
        suggested: liveRes.value,
        existingLinks: [{ kind: 'deal', targetId: DEAL_1 }],
      });
      expect(visibleAfterDeal?.deals).toEqual([]);

      // Explicit human tap confirms one proposal via addMeetingLink.
      const confirmed = await addMeetingLink(
        { client },
        { meetingId: MEETING_1, kind: 'deal', targetId: DEAL_1, isRecorder: true, role: 'member' },
      );
      expect(confirmed.ok).toBe(true);
      expect(addCalls).toBe(1);
    }
  });
});

describe('Mobile Meetings Slice 3l: meeting labels validation, CRUD, quick-picks, and cache sync', () => {
  it('enforces label view/manage guards and validates labels identically to @ludy/kernel-contract', async () => {
    const contract = await loadContract();

    expect(MEETING_LABELS_MAX).toBe(contract.MEETING_LABELS_MAX);
    expect(MEETING_LABEL_LENGTH_MAX).toBe(contract.MEETING_LABEL_LENGTH_MAX);
    expect(canViewMeetingLabels({ role: 'member' })).toBe(true);
    expect(canViewMeetingLabels({ role: 'viewer' })).toBe(false);
    expect(canManageMeetingLabels({ isRecorder: true, role: 'member' })).toBe(true);
    expect(canManageMeetingLabels({ isRecorder: false, role: 'admin' })).toBe(false);
    expect(canManageMeetingLabels({ isRecorder: true, role: 'viewer' })).toBe(false);

    const samples = [
      '',
      '   \t  ',
      'Khách VIP',
      '  Dự   án\twebsite  ',
      '😀'.repeat(40),
      '😀'.repeat(41),
      'Dòng 1\nDòng 2',
      'ẩn\u200bchữ',
      'an@example.com',
      'Gọi 0912 345 678',
      'MST 0312345678',
      'Mã ０９１２３４５',
      'Quý 4 2026',
      'Sprint 123456',
      // (#11635) Unicode spaces collapse to one ASCII space, as on the server; the fillers, an unpaired surrogate and a fullwidth or small "@" are refused.
      'Khách\u3000Hoa\u2003Sen',
      'Khách\u00a0Hoa\u202fSen',
      '\u2003Khách  Hoa \t Sen\u3000',
      '\u1680Dự\u205fán\u2009website\u200a',
      'a\u3164b',
      'a\u115fb',
      'a\u1160b',
      'a\uffa0b',
      'a\u2800b',
      'a\u034fb',
      'a\u180bb',
      'a\u2066b',
      'a\u{e0041}b',
      'a\ud800b',
      'x\udc00y',
      'cuối\ud83d',
      'an\uff20example.com',
      'an\ufe6bexample.com',
      'Gọi\u3000０９１２\u3000３４５\u3000６７８',
    ];

    for (const sample of samples) {
      expect(cleanMeetingLabelText(sample), `clean:${JSON.stringify(sample)}`).toBe(
        contract.cleanLabelText(sample),
      );
      expect(meetingLabelKey(sample), `key:${JSON.stringify(sample)}`).toBe(
        contract.labelKey(sample),
      );
      expect(validateMeetingLabel(sample), `problem:${JSON.stringify(sample)}`).toBe(
        contract.labelProblem(sample),
      );
    }

    expect(meetingLabelProblemKey('empty')).toBe('meetings.detail.labels.problem.empty');
    expect(meetingLabelProblemKey('too_long')).toBe('meetings.detail.labels.problem.tooLong');
    expect(meetingLabelProblemKey('control')).toBe('meetings.detail.labels.problem.control');
    expect(meetingLabelProblemKey('address')).toBe('meetings.detail.labels.problem.address');
    expect(meetingLabelProblemKey('digits')).toBe('meetings.detail.labels.problem.digits');
  });

  it('loads, adds (with dedup and 5-label cap), and removes labels with strict role/offline/confirmation guards', async () => {
    let addCalls = 0;
    let removeCalls = 0;
    const client = {
      meetings: {
        label: {
          list: async () => ({
            meetingId: MEETING_1,
            labels: [{ id: LABEL_1, label: 'Khách VIP' }],
          }),
          add: async ({ label }: { meetingId: string; label: string }) => {
            addCalls += 1;
            return { meetingId: MEETING_1, labelId: LABEL_2, label, created: true };
          },
          remove: async ({ labelId }: { meetingId: string; labelId: string }) => {
            removeCalls += 1;
            return { meetingId: MEETING_1, labelId };
          },
        },
      },
    } as unknown as LudyClient;

    // Viewer & offline blocked.
    expect(await loadMeetingLabels({ client }, { meetingId: MEETING_1, role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(
      await loadMeetingLabels({ client, isOffline: true }, { meetingId: MEETING_1, role: 'member' }),
    ).toEqual({ ok: false, reason: 'offline' });

    const loaded = await loadMeetingLabels({ client }, { meetingId: MEETING_1, role: 'member' });
    expect(loaded).toEqual({ ok: true, value: [{ id: LABEL_1, label: 'Khách VIP' }] });

    const existing: MeetingLabelItem[] = [{ id: LABEL_1, label: 'Khách VIP' }];
    expect(hasDuplicateMeetingLabel(existing, '  khách   vip ')).toBe(true);

    // Case-insensitive duplicate returns idempotently without RPC call.
    const dup = await addMeetingLabel(
      { client },
      { meetingId: MEETING_1, label: '  khách vip ', existingLabels: existing, isRecorder: true, role: 'member' },
    );
    expect(dup).toEqual({
      ok: true,
      value: { meetingId: MEETING_1, labelId: LABEL_1, label: 'Khách VIP', created: false },
    });
    expect(addCalls).toBe(0);

    // Invalid label rejected locally before RPC.
    expect(
      await addMeetingLabel(
        { client },
        { meetingId: MEETING_1, label: 'khach@example.com', existingLabels: existing, isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'label-invalid' });

    // Full (5 labels) rejected locally before RPC.
    const fiveLabels: MeetingLabelItem[] = Array.from({ length: 5 }, (_, i) => ({
      id: `00000000-0000-4000-8000-00000000081${i}`,
      label: `Nhãn ${i + 1}`,
    }));
    expect(
      await addMeetingLabel(
        { client },
        { meetingId: MEETING_1, label: 'Nhãn mới', existingLabels: fiveLabels, isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'label-limit' });
    expect(addCalls).toBe(0);

    // Valid add cleans whitespace before calling server.
    const added = await addMeetingLabel(
      { client },
      { meetingId: MEETING_1, label: '  Họp   tuần  ', existingLabels: existing, isRecorder: true, role: 'member' },
    );
    expect(added).toEqual({
      ok: true,
      value: { meetingId: MEETING_1, labelId: LABEL_2, label: 'Họp tuần', created: true },
    });
    expect(addCalls).toBe(1);

    // Remove requires confirmation and recorder role.
    expect(
      await removeMeetingLabel(
        { client },
        { meetingId: MEETING_1, labelId: LABEL_2, isRecorder: true, role: 'member', confirmed: false },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      await removeMeetingLabel(
        { client },
        { meetingId: MEETING_1, labelId: LABEL_2, isRecorder: false, role: 'owner', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(removeCalls).toBe(0);

    const removed = await removeMeetingLabel(
      { client },
      { meetingId: MEETING_1, labelId: LABEL_2, isRecorder: true, role: 'member', confirmed: true },
    );
    expect(removed).toEqual({ ok: true, value: { meetingId: MEETING_1, labelId: LABEL_2 } });
    expect(removeCalls).toBe(1);

    // Server MEETING_LABEL_NOT_FOUND maps to label-not-found (NOT meeting not-found).
    const goneClient = {
      meetings: {
        label: {
          remove: async () => {
            throw domainError('MEETING_LABEL_NOT_FOUND', 404);
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await removeMeetingLabel(
        { client: goneClient },
        { meetingId: MEETING_1, labelId: LABEL_2, isRecorder: true, role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'label-not-found', code: 'MEETING_LABEL_NOT_FOUND' });
  });

  it('collects quick-pick org labels, updates MeetingsListScreen query caches, and evicts new query keys on delete', () => {
    const known = collectKnownOrgLabels({
      meetings: [
        { labels: ['Họp tuần', 'Khách VIP', 'bad@email.test'] },
        { labels: ['họp tuần', 'Dự án web'] },
        { labels: ['Dự án web', 'Họp tuần'] },
      ],
      currentLabels: [{ label: 'khách vip' }],
    });
    expect(known).toEqual(['Họp tuần', 'Dự án web']);

    const qc = new QueryClient();
    const listKeyA = ['meetings', 'list', SERVER, ORG_A, USER_RECORDER, ''] as const;
    const listKeyB = ['meetings', 'list', SERVER, ORG_B, USER_RECORDER, ''] as const;
    const listKeyOtherServer = ['meetings', 'list', OTHER_SERVER, ORG_A, USER_RECORDER, ''] as const;

    qc.setQueryData(listKeyA, {
      pages: [[makeMeetingListItem(MEETING_1, 'M1', ['Cũ']), makeMeetingListItem(MEETING_2, 'M2', ['Giữ'])]],
      pageParams: [null],
    });
    qc.setQueryData(listKeyB, {
      pages: [[makeMeetingListItem(MEETING_1, 'M1 B', ['OrgB'])]],
      pageParams: [null],
    });
    qc.setQueryData(listKeyOtherServer, {
      pages: [[makeMeetingListItem(MEETING_1, 'M1 Other', ['Other'])]],
      pageParams: [null],
    });

    updateMeetingLabelsInCaches(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_RECORDER,
      meetingId: MEETING_1,
      labels: ['Khách VIP', 'Họp tuần'],
    });

    const updatedA = qc.getQueryData<{ pages: MeetingListItem[][] }>(listKeyA);
    expect(updatedA?.pages[0]?.[0]?.labels).toEqual(['Khách VIP', 'Họp tuần']);
    expect(updatedA?.pages[0]?.[1]?.labels).toEqual(['Giữ']);
    expect(qc.getQueryData<{ pages: MeetingListItem[][] }>(listKeyB)?.pages[0]?.[0]?.labels).toEqual(['OrgB']);
    expect(
      qc.getQueryData<{ pages: MeetingListItem[][] }>(listKeyOtherServer)?.pages[0]?.[0]?.labels,
    ).toEqual(['Other']);

    // Verify Slice 3l meeting-scoped query keys are evicted on delete without affecting siblings or other orgs.
    qc.setQueryData(['meetings', 'links', SERVER, ORG_A, USER_RECORDER, MEETING_1], { links: [] });
    qc.setQueryData(['meetings', 'link-suggestions', SERVER, ORG_A, USER_RECORDER, MEETING_1], { tainted: true });
    qc.setQueryData(['meetings', 'labels', SERVER, ORG_A, USER_RECORDER, MEETING_1], []);
    qc.setQueryData(['meetings', 'links', SERVER, ORG_A, USER_RECORDER, MEETING_2], { keep: true });
    qc.setQueryData(['meetings', 'labels', SERVER, ORG_B, USER_RECORDER, MEETING_1], { keep: 'orgB' });

    evictDeletedMeetingQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      meetingId: MEETING_1,
    });

    expect(qc.getQueryData(['meetings', 'links', SERVER, ORG_A, USER_RECORDER, MEETING_1])).toBeUndefined();
    expect(
      qc.getQueryData(['meetings', 'link-suggestions', SERVER, ORG_A, USER_RECORDER, MEETING_1]),
    ).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'labels', SERVER, ORG_A, USER_RECORDER, MEETING_1])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'links', SERVER, ORG_A, USER_RECORDER, MEETING_2])).toEqual({
      keep: true,
    });
    expect(qc.getQueryData(['meetings', 'labels', SERVER, ORG_B, USER_RECORDER, MEETING_1])).toEqual({
      keep: 'orgB',
    });

    // Verify normalization deduplicates invalid/duplicate entries.
    const dupLinks: ResolvedMeetingLink[] = [
      {
        id: LINK_1,
        meetingId: MEETING_1,
        kind: 'party',
        targetId: PARTY_1,
        displayName: '  Hoa Sen ',
        createdBy: USER_RECORDER,
        createdAt: '2026-12-15T08:00:00.000Z',
      },
      {
        id: LINK_1.toUpperCase(),
        meetingId: MEETING_1,
        kind: 'party',
        targetId: PARTY_1,
        displayName: 'Duplicate',
        createdBy: USER_RECORDER,
        createdAt: '2026-12-15T08:01:00.000Z',
      },
    ];
    expect(normalizeResolvedMeetingLinks(dupLinks)).toHaveLength(1);
    expect(normalizeResolvedMeetingLinks(dupLinks)[0]?.displayName).toBe('Hoa Sen');
  });
});

describe('Mobile Meetings Slice 3l: contract schema alignment, i18n parity, and UI hygiene/a11y', () => {
  it('matches @ludy/kernel-contract schemas and limits for links, pickers, and labels', async () => {
    const contract = await loadContract();

    expect([...MEETING_LINK_KINDS]).toEqual([...contract.MEETING_LINK_KINDS]);
    expect([...MEETING_ADDABLE_LINK_KINDS]).toEqual(['party', 'deal', 'project']);
    expect(MEETING_LINK_SUGGEST_MAX).toBe(contract.MEETING_LINK_SUGGEST_MAX);
    expect(MEETING_LINK_TARGETS_MAX).toBe(contract.MEETING_LINK_TARGETS_MAX);
    expect(PARTY_SEARCH_LIMIT).toBe(contract.PARTY_SEARCH_LIMIT);

    for (const kind of MEETING_ADDABLE_LINK_KINDS) {
      const built = buildMeetingLinkAddPayload({ meetingId: MEETING_1, kind, targetId: PARTY_1 });
      expect(built.ok).toBe(true);
      if (built.ok) {
        expect(contract.zMeetingLinkAdd.safeParse(built.payload).success).toBe(true);
      }
    }
    const rem = buildMeetingLinkRemovePayload({ meetingId: MEETING_1, linkId: LINK_1 });
    expect(rem.ok).toBe(true);
    if (rem.ok) {
      expect(contract.zMeetingLinkRemove.safeParse(rem.payload).success).toBe(true);
    }
    expect(contract.zMeetingRef.safeParse({ meetingId: MEETING_1 }).success).toBe(true);
    expect(contract.zPartySearchQuery.safeParse({ q: 'Hoa Sen', limit: 10 }).success).toBe(true);
    expect(contract.zPartyDealsQuery.safeParse({ partyId: PARTY_1 }).success).toBe(true);
    expect(contract.zDealRef.safeParse({ dealId: DEAL_1 }).success).toBe(true);
    expect(
      contract.zProjectListInput.safeParse({ status: ['active', 'on_hold'], limit: 50 }).success,
    ).toBe(true);
    expect(contract.zLabelAdd.safeParse({ meetingId: MEETING_1, label: 'Khách VIP' }).success).toBe(true);
    expect(contract.zLabelRemove.safeParse({ meetingId: MEETING_1, labelId: LABEL_1 }).success).toBe(true);
  });

  it('maps every new failure reason and i18n key to non-empty VI and EN copy without em/en dashes', () => {
    const newReasons = [
      'link-target-not-found',
      'link-not-found',
      'meeting-has-deal',
      'meeting-has-project',
      'deal-link-unavailable',
      'project-link-unavailable',
      'crm-module-disabled',
      'projects-module-disabled',
      'label-invalid',
      'label-limit',
      'label-not-found',
    ] as const;

    for (const reason of newReasons) {
      const key = safeMeetingErrorKey(reason);
      expect(MESSAGES.vi[key].trim().length, `vi:${key}`).toBeGreaterThan(0);
      expect(MESSAGES.en[key].trim().length, `en:${key}`).toBeGreaterThan(0);
      expect(MESSAGES.vi[key], `vi:${key}`).not.toMatch(/[—–]/);
      expect(MESSAGES.en[key], `en:${key}`).not.toMatch(/[—–]/);
    }

    const slice3lKeys = (Object.keys(MESSAGES.vi) as Array<keyof typeof MESSAGES.vi>).filter(
      (key) =>
        key.startsWith('meetings.detail.links.') || key.startsWith('meetings.detail.labels.'),
    );
    expect(slice3lKeys.length).toBeGreaterThan(50);
    for (const key of slice3lKeys) {
      expect(MESSAGES.vi[key].trim().length, `vi:${key}`).toBeGreaterThan(0);
      expect(MESSAGES.en[key].trim().length, `en:${key}`).toBeGreaterThan(0);
      expect(MESSAGES.vi[key], `vi:${key}`).not.toMatch(/[—–]/);
      expect(MESSAGES.en[key], `en:${key}`).not.toMatch(/[—–]/);
    }
  });

  it('verifies MeetingLinksCard, MeetingLabelsCard, and MeetingDetailScreen hygiene, SPDX headers, a11y, and tenant keying', () => {
    const linksSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingLinksCard.tsx'),
      'utf8',
    );
    const labelsSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingLabelsCard.tsx'),
      'utf8',
    );
    const detailSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'),
      'utf8',
    );

    for (const [name, src] of [
      ['MeetingLinksCard.tsx', linksSrc],
      ['MeetingLabelsCard.tsx', labelsSrc],
    ] as const) {
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), name).toBe(true);
      expect(src, name).not.toMatch(/[—–]/);
      expect(src, name).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src, name).toContain('Alert.alert(');
      expect(src, name).toContain('minHeight: 48');
      expect(src, name).toContain('accessibilityRole="button"');
      expect(src, name).toContain('accessibilityLabel={');
      expect(src, name).toContain('accessibilityState={{');
      expect(src, name).toContain('isSameTenantSessionEpoch(');
      expect(src, name).toContain('isSameTenantEpoch(');
      expect(src, name).not.toMatch(/Hỏi (Ly|Uy|Dy|My|Ty)/);
    }

    expect(linksSrc).toContain('accessibilityRole="tablist"');
    expect(linksSrc).toContain("t('meetings.detail.links.removing')");
    expect(labelsSrc).toContain("t('meetings.detail.labels.viewerRestricted')");
    expect(detailSrc).toContain('initialMeeting?.labels ?? []');

    expect(detailSrc).toContain('<MeetingLabelsCard');
    expect(detailSrc).toContain('key={`labels:${serverUrl}:${orgSlug}:${userId ?? \'\'}:${meetingId}`}');
    expect(detailSrc).toContain('<MeetingLinksCard');
    expect(detailSrc).toContain('key={`links:${serverUrl}:${orgSlug}:${userId ?? \'\'}:${meetingId}`}');
  });
});
