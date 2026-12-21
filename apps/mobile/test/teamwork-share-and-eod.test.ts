// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 35C Slice 3 (#10841):
// 1-Tap Client Portal & Org Wiki/SOP Native Share (ADR-0062 token hygiene, SERVER_POLICY origin checks,
// strict private-note refusal) + Metered @Vy Mobile End-of-Day Wrap-Up (all AI states, local fallback,
// human-confirmed rollover & draft timesheet submission, standup share, encrypted offline cache & wipes).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { serverPolicy } from '../src/config.ts';
import { MESSAGES } from '../src/i18n.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import {
  MAX_EOD_CACHE_CHUNK_BYTES,
  createTeamworkEodCache,
  type CachedTeamworkEodSnapshot,
} from '../src/screens/teamwork/eod-cache.ts';
import {
  MAX_TIMESHEET_BATCH_SUBMIT_IDS,
  applyEodItemRolledOverToSnapshot,
  applyTaskDueUpdatedToMyWorkSnapshot,
  buildLocalDeterministicEodWrapup,
  buildStandupShareMessage,
  canSubmitDraftTimesheet,
  eodAiStateHintKey,
  extractTimesheetEodSummary,
  isEodAiTainted,
  loadDailyReviewFromServer,
  rolloverEodItemOnServer,
  shouldAutoExpandEodCard,
  submitDraftTimesheetOnServer,
  toCachedEodSnapshot,
  type DailyReviewApiResult,
  type EodWrapupClient,
} from '../src/screens/teamwork/eod-wrapup-model.ts';
import { TEAMWORK_MESSAGES_EN, TEAMWORK_MESSAGES_VI } from '../src/screens/teamwork/i18n-teamwork.ts';
import {
  DEFAULT_NOTE_SHARE_EXPIRY_DAYS,
  DEFAULT_PORTAL_EXPIRY_DAYS,
  buildNoteShareUrl,
  buildPortalShareUrl,
  buildWikiShareUrl,
  canShareOrgDoc,
  canShareOrgWiki,
  canSharePortalLink,
  createNoteShareLinkOnServer,
  createPortalLinkOnServer,
  createWikiShareLinkOnServer,
  defaultPortalLinkLabel,
  deriveShareLinkState,
  loadOrgDocShareLinksOnServer,
  loadPortalLinksOnServer,
  revokeNoteShareLinkOnServer,
  revokePortalLinkOnServer,
  revokeWikiShareLinkOnServer,
  rotatePortalLinkOnServer,
  type DocShareClient,
  type PortalShareClient,
} from '../src/screens/teamwork/share-links-model.ts';
import type { CachedMyWorkSnapshot } from '../src/screens/teamwork/cache.ts';
import type { ProjectTimeWeeklyGridApiResult } from '../src/screens/teamwork/time-model.ts';
import { SERVER, counterCrypto, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';
const PROJECT_1_ID = '01950000-0000-7000-8000-000000000101';
const LINK_1_ID = '01950000-0000-7000-8000-000000000201';
const NOTE_1_ID = '01950000-0000-7000-8000-000000000301';
const NOTEBOOK_1_ID = '01950000-0000-7000-8000-000000000401';
const TODO_1_ID = '01950000-0000-7000-8000-000000000501';
const TASK_1_ID = '01950000-0000-7000-8000-000000000601';
const ENTRY_DRAFT_1 = '01950000-0000-7000-8000-000000000701';
const ENTRY_RUNNING_1 = '01950000-0000-7000-8000-000000000702';
const ENTRY_SUBMITTED_1 = '01950000-0000-7000-8000-000000000703';

const VALID_TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE';

function makeDailyReview(overrides: Partial<DailyReviewApiResult> = {}): DailyReviewApiResult {
  return {
    ai: 'used',
    tainted: true,
    runId: '01950000-0000-7000-8000-000000000901',
    today: '2026-08-20',
    tomorrow: '2026-08-21',
    counts: {
      completedToday: 2,
      completedTodosToday: 1,
      completedTasksToday: 1,
      unfinishedToday: 1,
      overdue: 1,
    },
    summary: 'Hoàn thành 2 việc hôm nay, còn 2 việc cần xử lý hoặc dời sang ngày mai.',
    completedToday: [
      {
        id: '01950000-0000-7000-8000-000000000801',
        kind: 'todo',
        title: 'Gọi khách hàng A',
        priority: 2,
        tags: [],
        projectName: null,
        completedAt: '2026-08-20T04:00:00.000Z',
      },
    ],
    unfinished: [
      {
        id: TODO_1_ID,
        kind: 'todo',
        title: 'Gửi báo giá đợt 2',
        priority: 1,
        dueOn: '2026-08-19',
        overdue: true,
        tags: [],
        revision: 3,
        projectName: null,
        suggestedDueOn: '2026-08-21',
        reason: 'Overdue personal to-do',
      },
      {
        id: TASK_1_ID,
        kind: 'task',
        title: 'Chốt nghiệm thu giai đoạn 1',
        priority: null,
        dueOn: '2026-08-20',
        overdue: false,
        tags: [],
        revision: 4,
        projectName: 'Dự án Alpha',
        suggestedDueOn: '2026-08-21',
        reason: 'Due today',
      },
    ],
    tomorrowTop3: [
      {
        id: TODO_1_ID,
        kind: 'todo',
        title: 'Gửi báo giá đợt 2',
        priority: 1,
        dueOn: '2026-08-19',
        reason: 'Ưu tiên cao nhất',
      },
    ],
    standupDraft: 'Hôm nay xong 2 việc.\nCòn 2 việc dự kiến dời sang ngày mai.',
    ...overrides,
  };
}

function makeCachedEod(
  overrides: Partial<Omit<CachedTeamworkEodSnapshot, 'v'>> = {},
): Omit<CachedTeamworkEodSnapshot, 'v'> {
  return {
    ...toCachedEodSnapshot({
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      timeZone: 'Asia/Ho_Chi_Minh',
      language: 'vi',
      savedAt: 1_750_000_000_000,
      data: makeDailyReview(),
    }),
    ...overrides,
  };
}

function makeWeeklyGrid(options: { includeRunning?: boolean } = {}): ProjectTimeWeeklyGridApiResult {
  const days = [
    '2026-08-17',
    '2026-08-18',
    '2026-08-19',
    '2026-08-20',
    '2026-08-21',
    '2026-08-22',
    '2026-08-23',
  ];
  const entries: ProjectTimeWeeklyGridApiResult['rows'][number]['days'][number]['entries'] = [
    {
      id: ENTRY_DRAFT_1,
      projectId: PROJECT_1_ID,
      taskId: TASK_1_ID,
      taskTitle: 'Chốt nghiệm thu giai đoạn 1',
      userId: USER_1_ID,
      userDisplayName: 'An Nguyen',
      startedAt: '2026-08-20T01:00:00.000Z',
      endedAt: '2026-08-20T03:30:00.000Z',
      durationMinutes: 150,
      billable: true,
      hourlyRate: null,
      billableAmount: null,
      note: 'Client deliverables',
      billedAt: null,
      invoiceRef: null,
      running: false,
      canManage: true,
      createdAt: '2026-08-20T01:00:00.000Z',
      updatedAt: '2026-08-20T03:30:00.000Z',
      approvalStatus: 'draft',
      submittedAt: null,
      submittedBy: null,
      approvedAt: null,
      approvedBy: null,
      rejectionNote: null,
      financeDraftId: null,
      financeHandoffAt: null,
      hrContractorPayoutId: null,
      hrPayoutHandoffAt: null,
      financeLiveStatus: null,
      hrLiveStatus: null,
    },
    {
      id: ENTRY_SUBMITTED_1,
      projectId: PROJECT_1_ID,
      taskId: TASK_1_ID,
      taskTitle: 'Chốt nghiệm thu giai đoạn 1',
      userId: USER_1_ID,
      userDisplayName: 'An Nguyen',
      startedAt: '2026-08-20T04:00:00.000Z',
      endedAt: '2026-08-20T05:00:00.000Z',
      durationMinutes: 60,
      billable: true,
      hourlyRate: null,
      billableAmount: null,
      note: 'Standup',
      billedAt: null,
      invoiceRef: null,
      running: false,
      canManage: true,
      createdAt: '2026-08-20T04:00:00.000Z',
      updatedAt: '2026-08-20T05:00:00.000Z',
      approvalStatus: 'submitted',
      submittedAt: '2026-08-20T05:05:00.000Z',
      submittedBy: USER_1_ID,
      approvedAt: null,
      approvedBy: null,
      rejectionNote: null,
      financeDraftId: null,
      financeHandoffAt: null,
      hrContractorPayoutId: null,
      hrPayoutHandoffAt: null,
      financeLiveStatus: null,
      hrLiveStatus: null,
    },
  ];
  if (options.includeRunning) {
    entries.push({
      id: ENTRY_RUNNING_1,
      projectId: PROJECT_1_ID,
      taskId: TASK_1_ID,
      taskTitle: 'Chốt nghiệm thu giai đoạn 1',
      userId: USER_1_ID,
      userDisplayName: 'An Nguyen',
      startedAt: '2026-08-20T08:00:00.000Z',
      endedAt: null,
      durationMinutes: null,
      billable: true,
      hourlyRate: null,
      billableAmount: null,
      note: 'In progress',
      billedAt: null,
      invoiceRef: null,
      running: true,
      canManage: true,
      createdAt: '2026-08-20T08:00:00.000Z',
      updatedAt: '2026-08-20T08:00:00.000Z',
      approvalStatus: 'draft',
      submittedAt: null,
      submittedBy: null,
      approvedAt: null,
      approvedBy: null,
      rejectionNote: null,
      financeDraftId: null,
      financeHandoffAt: null,
      hrContractorPayoutId: null,
      hrPayoutHandoffAt: null,
      financeLiveStatus: null,
      hrLiveStatus: null,
    });
  }
  return {
    weekStartOn: '2026-08-17',
    weekEndOn: '2026-08-23',
    days,
    timeZone: 'Asia/Ho_Chi_Minh',
    userId: USER_1_ID,
    userDisplayName: 'An Nguyen',
    projectId: null,
    financeEnabled: false,
    hrEnabled: false,
    truncated: false,
    dayTotals: days.map((date) => ({
      date,
      totalMinutes: date === '2026-08-20' ? 210 : 0,
      billableMinutes: date === '2026-08-20' ? 210 : 0,
      totalHours: date === '2026-08-20' ? '3.50' : '0.00',
      billableHours: date === '2026-08-20' ? '3.50' : '0.00',
      entryCount: date === '2026-08-20' ? entries.length : 0,
    })),
    rows: [
      {
        projectId: PROJECT_1_ID,
        projectName: 'Dự án Alpha',
        projectCurrency: 'VND',
        taskId: TASK_1_ID,
        taskTitle: 'Chốt nghiệm thu giai đoạn 1',
        canManageProject: true,
        totalMinutes: 210,
        billableMinutes: 210,
        totalHours: '3.50',
        billableHours: '3.50',
        billableAmount: '0',
        laborCostAmount: null,
        days: days.map((date) => ({
          date,
          totalMinutes: date === '2026-08-20' ? 210 : 0,
          billableMinutes: date === '2026-08-20' ? 210 : 0,
          entryCount: date === '2026-08-20' ? entries.length : 0,
          entries: date === '2026-08-20' ? entries : [],
        })),
      },
    ],
    totals: {
      entryCount: entries.length,
      draftCount: options.includeRunning ? 2 : 1,
      submittedCount: 1,
      approvedCount: 0,
      runningCount: options.includeRunning ? 1 : 0,
      billedCount: 0,
      hrHandedOffCount: 0,
      totalMinutes: 210,
      billableMinutes: 210,
      nonBillableMinutes: 0,
      totalHours: '3.50',
      billableHours: '3.50',
      nonBillableHours: '0.00',
      currency: 'VND',
      mixedCurrency: false,
      billableAmount: null,
      laborCostAmount: null,
    },
  };
}

describe('1-Tap Portal & Wiki Native Share (Wave 35C Slice 3, #10841)', () => {
  it('validates capability URLs and enforces SERVER_POLICY + split-origin Cloud mapping', () => {
    const cloudPolicy = serverPolicy('https://api.ludy.vn', 'false');
    const customAllowedPolicy = serverPolicy(undefined, '1');

    // Split-origin Ludy Cloud: api.ludy.vn -> app.ludy.vn
    expect(
      buildPortalShareUrl(
        'https://api.ludy.vn',
        { portalPath: `/-/portal#${VALID_TOKEN}`, token: VALID_TOKEN },
        { policy: cloudPolicy },
      ),
    ).toBe(`https://app.ludy.vn/-/portal#${VALID_TOKEN}`);

    expect(
      buildNoteShareUrl('https://api.ludy.vn', VALID_TOKEN, { policy: cloudPolicy }),
    ).toBe(`https://app.ludy.vn/-/note#${VALID_TOKEN}`);

    expect(
      buildWikiShareUrl('https://api.ludy.vn', VALID_TOKEN, { policy: cloudPolicy }),
    ).toBe(`https://app.ludy.vn/-/wiki#${VALID_TOKEN}`);

    // Self-hosted single-origin when allowed by policy
    expect(
      buildPortalShareUrl(
        'https://office.acme.vn',
        { token: VALID_TOKEN },
        { policy: customAllowedPolicy },
      ),
    ).toBe(`https://office.acme.vn/-/portal#${VALID_TOKEN}`);

    // Rejects disallowed custom origin when policy locks to Cloud
    expect(
      buildPortalShareUrl(
        'https://evil.example.com',
        { token: VALID_TOKEN },
        { policy: cloudPolicy },
      ),
    ).toBeNull();

    // Rejects mismatched portalPath vs token, wrong path, query strings, short tokens, or credentials
    expect(
      buildPortalShareUrl('https://api.ludy.vn', {
        portalPath: `/-/portal#${VALID_TOKEN}`,
        token: 'ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ',
      }),
    ).toBeNull();
    expect(
      buildPortalShareUrl('https://api.ludy.vn', {
        portalPath: `/-/evil#${VALID_TOKEN}`,
      }),
    ).toBeNull();
    expect(
      buildNoteShareUrl('https://api.ludy.vn', 'short-token'),
    ).toBeNull();
    expect(
      buildWikiShareUrl('https://user:pass@api.ludy.vn', VALID_TOKEN),
    ).toBeNull();
    expect(
      buildPortalShareUrl('https://api.ludy.vn/extra?foo=bar', { token: VALID_TOKEN }),
    ).toBeNull();
  });

  it('strictly gates Portal sharing on canManage and refuses Private notes with zero RPC calls', async () => {
    expect(canSharePortalLink({ canManage: true, role: 'member' })).toBe(true);
    expect(canSharePortalLink({ canManage: false, role: 'owner' })).toBe(false);
    expect(canSharePortalLink({ canManage: true, role: 'viewer' })).toBe(false);

    // Private notes are NEVER shareable, even for org owners
    const privateDoc = { id: NOTE_1_ID, visibility: 'private' as const, mine: true, notebookId: NOTEBOOK_1_ID };
    expect(canShareOrgDoc({ doc: privateDoc, role: 'owner' })).toBe(false);
    expect(canShareOrgWiki({ doc: privateDoc, role: 'owner' })).toBe(false);

    // Org notes require non-viewer + owner/admin/author; wiki links require owner/admin or notebook author
    const orgDocAuthor = { id: NOTE_1_ID, visibility: 'org' as const, mine: true, notebookId: NOTEBOOK_1_ID };
    const orgDocOther = { id: NOTE_1_ID, visibility: 'org' as const, mine: false, notebookId: null };
    expect(canShareOrgDoc({ doc: orgDocAuthor, role: 'member' })).toBe(true);
    expect(canShareOrgWiki({ doc: orgDocAuthor, role: 'member' })).toBe(false);
    expect(canShareOrgWiki({ doc: orgDocAuthor, role: 'member', notebookMine: false })).toBe(false);
    expect(canShareOrgWiki({ doc: orgDocAuthor, role: 'member', notebookMine: true })).toBe(true);
    expect(canShareOrgWiki({ doc: orgDocAuthor, role: 'admin' })).toBe(true);
    expect(canShareOrgDoc({ doc: orgDocOther, role: 'member' })).toBe(false);
    expect(canShareOrgDoc({ doc: orgDocOther, role: 'admin' })).toBe(true);
    expect(canShareOrgWiki({ doc: orgDocOther, role: 'admin' })).toBe(false);
    expect(canShareOrgDoc({ doc: orgDocAuthor, role: 'viewer' })).toBe(false);
    expect(canShareOrgWiki({ doc: orgDocAuthor, role: 'viewer', notebookMine: true })).toBe(false);

    // Defense-in-depth: private note RPC wrappers make ZERO network calls
    const listNotes = vi.fn();
    const createNote = vi.fn();
    const revokeNote = vi.fn();
    const listWiki = vi.fn();
    const createWiki = vi.fn();
    const revokeWiki = vi.fn();
    const docClient: DocShareClient = {
      notes: {
        shareLinks: { list: listNotes, create: createNote, revoke: revokeNote },
        wikiLinks: { list: listWiki, create: createWiki, revoke: revokeWiki },
      },
    };

    const loadPrivate = await loadOrgDocShareLinksOnServer({ client: docClient, doc: privateDoc });
    const createPrivatePage = await createNoteShareLinkOnServer({ client: docClient, doc: privateDoc });
    const createPrivateWiki = await createWikiShareLinkOnServer({ client: docClient, doc: privateDoc });

    expect(loadPrivate.ok).toBe(false);
    expect(!loadPrivate.ok && loadPrivate.code).toBe('NOTE_SHARE_ORG_ONLY');
    expect(createPrivatePage.ok).toBe(false);
    expect(createPrivateWiki.ok).toBe(false);
    expect(listNotes).not.toHaveBeenCalled();
    expect(createNote).not.toHaveBeenCalled();
    expect(listWiki).not.toHaveBeenCalled();
    expect(createWiki).not.toHaveBeenCalled();
  });

  it('invokes portal create/rotate/revoke with defaults and idempotencyKey, and tolerates private wiki parent fallback', async () => {
    const portalClient: PortalShareClient = {
      projects: {
        portal: {
          linkList: vi.fn().mockResolvedValue({
            projectId: PROJECT_1_ID,
            canWrite: true,
            canManage: true,
            links: [],
          }),
          linkCreate: vi.fn().mockResolvedValue({
            link: {
              id: LINK_1_ID,
              projectId: PROJECT_1_ID,
              label: 'Dự án Alpha',
              state: 'live',
              expiresAt: '2026-09-20T00:00:00.000Z',
              revokedAt: null,
              createdAt: '2026-08-20T00:00:00.000Z',
            },
            token: VALID_TOKEN,
            portalPath: `/-/portal#${VALID_TOKEN}`,
          }),
          linkRotate: vi.fn().mockResolvedValue({
            link: {
              id: LINK_1_ID,
              projectId: PROJECT_1_ID,
              label: 'Dự án Alpha',
              state: 'live',
              expiresAt: '2026-09-20T00:00:00.000Z',
              revokedAt: null,
              createdAt: '2026-08-20T00:00:00.000Z',
            },
            token: VALID_TOKEN,
            portalPath: `/-/portal#${VALID_TOKEN}`,
          }),
          linkRevoke: vi.fn().mockResolvedValue({ link: { id: LINK_1_ID, state: 'revoked' } }),
        },
      },
    };

    const listRes = await loadPortalLinksOnServer({ client: portalClient, projectId: PROJECT_1_ID });
    expect(listRes.ok).toBe(true);

    const created = await createPortalLinkOnServer({
      client: portalClient,
      projectId: PROJECT_1_ID,
      label: defaultPortalLinkLabel('Dự án Alpha', 'vi'),
    });
    expect(created.ok).toBe(true);
    expect(portalClient.projects.portal.linkCreate).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      label: 'Dự án Alpha',
      expiresInDays: DEFAULT_PORTAL_EXPIRY_DAYS,
    });

    const rotated = await rotatePortalLinkOnServer({
      client: portalClient,
      portalLinkId: LINK_1_ID,
    });
    expect(rotated.ok).toBe(true);
    expect(portalClient.projects.portal.linkRotate).toHaveBeenCalledWith({
      portalLinkId: LINK_1_ID,
      expiresInDays: DEFAULT_PORTAL_EXPIRY_DAYS,
    });

    const revoked = await revokePortalLinkOnServer({
      client: portalClient,
      portalLinkId: LINK_1_ID,
      crypto: counterCrypto(),
    });
    expect(revoked.ok).toBe(true);
    expect(portalClient.projects.portal.linkRevoke).toHaveBeenCalledWith(
      expect.objectContaining({
        portalLinkId: LINK_1_ID,
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      }),
    );

    // Org note whose parent notebook rejects wikiLinks.list still succeeds for page links
    const docClient: DocShareClient = {
      notes: {
        shareLinks: {
          list: vi.fn().mockResolvedValue([]),
          create: vi.fn().mockResolvedValue({ link: { id: LINK_1_ID, expiresAt: null }, token: VALID_TOKEN }),
          revoke: vi.fn().mockResolvedValue({ id: LINK_1_ID, noteId: NOTE_1_ID, revokedAt: '2026-08-20T10:00:00Z' }),
        },
        wikiLinks: {
          list: vi.fn().mockRejectedValue({ code: 'NOTEBOOK_SHARE_ORG_ONLY', status: 403 }),
          create: vi.fn().mockResolvedValue({ link: { id: LINK_1_ID, expiresAt: null }, token: VALID_TOKEN }),
          revoke: vi.fn().mockResolvedValue({ id: LINK_1_ID, notebookId: NOTEBOOK_1_ID, revokedAt: '2026-08-20T10:00:00Z' }),
        },
      },
    };
    const orgDoc = { id: NOTE_1_ID, visibility: 'org' as const, notebookId: NOTEBOOK_1_ID };
    const loadedOrg = await loadOrgDocShareLinksOnServer({ client: docClient, doc: orgDoc, role: 'owner' });
    expect(loadedOrg.ok).toBe(true);
    if (loadedOrg.ok) {
      expect(loadedOrg.value.wikiSupported).toBe(false);
      expect(loadedOrg.value.wikiCanManage).toBe(false);
      expect(loadedOrg.value.noteLinks).toEqual([]);
    }

    // Member who authored the note inside another member's org notebook sees wiki links read-only (wikiCanManage: false)
    const memberNotNotebookAuthorClient: DocShareClient = {
      notes: {
        shareLinks: docClient.notes.shareLinks,
        wikiLinks: {
          list: vi.fn().mockResolvedValue([]),
          create: vi.fn().mockResolvedValue({ link: { id: LINK_1_ID, expiresAt: null }, token: VALID_TOKEN }),
          revoke: vi.fn().mockResolvedValue({ id: LINK_1_ID, notebookId: NOTEBOOK_1_ID, revokedAt: '2026-08-20T10:00:00Z' }),
        },
        notebooks: {
          list: vi.fn().mockResolvedValue({
            notebooks: [
              {
                id: NOTEBOOK_1_ID,
                authorUserId: USER_2_ID,
                mine: false,
                editable: false,
                visibility: 'org',
                name: 'Company Wiki',
                stackName: null,
                pinned: false,
                sortKey: '0001',
                noteCount: 3,
                revision: 1,
                createdAt: '2026-08-01T00:00:00Z',
                updatedAt: '2026-08-01T00:00:00Z',
              },
            ],
            allCount: 3,
            unfiledCount: 0,
          }),
        },
      },
    };
    const memberOtherNotebook = await loadOrgDocShareLinksOnServer({
      client: memberNotNotebookAuthorClient,
      doc: orgDoc,
      role: 'member',
    });
    expect(memberOtherNotebook.ok).toBe(true);
    if (memberOtherNotebook.ok) {
      expect(memberOtherNotebook.value.wikiSupported).toBe(true);
      expect(memberOtherNotebook.value.wikiCanManage).toBe(false);
    }

    // Member who owns the org notebook can manage wiki links (wikiCanManage: true)
    const memberOwnsNotebookClient: DocShareClient = {
      notes: {
        ...memberNotNotebookAuthorClient.notes,
        notebooks: {
          list: vi.fn().mockResolvedValue({
            notebooks: [
              {
                id: NOTEBOOK_1_ID,
                authorUserId: USER_1_ID,
                mine: true,
                editable: true,
                visibility: 'org',
                name: 'Team Wiki',
                stackName: null,
                pinned: false,
                sortKey: '0001',
                noteCount: 3,
                revision: 1,
                createdAt: '2026-08-01T00:00:00Z',
                updatedAt: '2026-08-01T00:00:00Z',
              },
            ],
            allCount: 3,
            unfiledCount: 0,
          }),
        },
      },
    };
    const memberOwnedNotebook = await loadOrgDocShareLinksOnServer({
      client: memberOwnsNotebookClient,
      doc: orgDoc,
      role: 'member',
    });
    expect(memberOwnedNotebook.ok).toBe(true);
    if (memberOwnedNotebook.ok) {
      expect(memberOwnedNotebook.value.wikiSupported).toBe(true);
      expect(memberOwnedNotebook.value.wikiCanManage).toBe(true);
    }

    const createdPage = await createNoteShareLinkOnServer({ client: docClient, doc: orgDoc });
    expect(createdPage.ok).toBe(true);
    expect(docClient.notes.shareLinks.create).toHaveBeenCalledWith({
      noteId: NOTE_1_ID,
      expiresInDays: DEFAULT_NOTE_SHARE_EXPIRY_DAYS,
    });
    const revokedPage = await revokeNoteShareLinkOnServer({ client: docClient, shareLinkId: LINK_1_ID });
    expect(revokedPage.ok).toBe(true);
    const revokedWiki = await revokeWikiShareLinkOnServer({ client: docClient, shareLinkId: LINK_1_ID });
    expect(revokedWiki.ok).toBe(true);

    expect(deriveShareLinkState({ revokedAt: '2026-08-20T00:00:00Z', expiresAt: null })).toBe('revoked');
    expect(deriveShareLinkState({ revokedAt: null, expiresAt: '2020-01-01T00:00:00Z' }, Date.parse('2026-08-20T00:00:00Z'))).toBe('expired');
    expect(deriveShareLinkState({ revokedAt: null, expiresAt: '2027-01-01T00:00:00Z' }, Date.parse('2026-08-20T00:00:00Z'))).toBe('live');
  });

  it('enforces ADR-0062 in-memory-only token hygiene in ShareLinkSheet source', () => {
    const sheetSource = readFileSync(
      join(import.meta.dirname, '..', 'src', 'screens', 'teamwork', 'ShareLinkSheet.tsx'),
      'utf8',
    );
    expect(sheetSource).not.toContain('secureKeyValue');
    expect(sheetSource).not.toContain('teamworkEodCache');
    expect(sheetSource).not.toContain('teamworkSopCache');
    expect(sheetSource).not.toContain('teamworkProjectsCache');
    expect(sheetSource).toContain('session.subscribe');
    expect(sheetSource).toContain('SERVER_POLICY');
    expect(sheetSource).toContain('Alert.alert');
  });
});

describe('Metered @Vy Mobile End-of-Day Wrap-Up (Wave 35C Slice 3, #10841)', () => {
  it('auto-expands at/after 16:00 local time and handles all AI states + deterministic local fallback', async () => {
    // 08:59 UTC = 15:59 Asia/Ho_Chi_Minh (< 16:00)
    expect(shouldAutoExpandEodCard(new Date('2026-08-20T08:59:00.000Z'), 'Asia/Ho_Chi_Minh')).toBe(false);
    // 09:00 UTC = 16:00 Asia/Ho_Chi_Minh (>= 16:00)
    expect(shouldAutoExpandEodCard(new Date('2026-08-20T09:00:00.000Z'), 'Asia/Ho_Chi_Minh')).toBe(true);
    // 11:30 UTC = 18:30 Asia/Ho_Chi_Minh (>= 16:00)
    expect(shouldAutoExpandEodCard(new Date('2026-08-20T11:30:00.000Z'), 'Asia/Ho_Chi_Minh')).toBe(true);

    expect(isEodAiTainted({ ai: 'used', tainted: true })).toBe(true);
    expect(isEodAiTainted({ ai: 'off', tainted: false })).toBe(false);
    expect(isEodAiTainted({ ai: 'budget', tainted: false })).toBe(false);
    expect(isEodAiTainted({ ai: 'unavailable', tainted: false })).toBe(false);
    expect(isEodAiTainted({ ai: 'local', tainted: false })).toBe(false);

    expect(eodAiStateHintKey('used')).toBe('teamwork.eod.taintedNotice');
    expect(eodAiStateHintKey('off')).toBe('teamwork.eod.stateOff');
    expect(eodAiStateHintKey('budget')).toBe('teamwork.eod.stateBudget');
    expect(eodAiStateHintKey('unavailable')).toBe('teamwork.eod.stateUnavailable');
    expect(eodAiStateHintKey('local')).toBe('teamwork.eod.stateLocalFallback');

    // Local deterministic fallback when Notes module is disabled or offline
    const myWork: CachedMyWorkSnapshot = {
      v: 1,
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      timeZone: 'Asia/Ho_Chi_Minh',
      savedAt: 1_750_000_000_000,
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
      todos: [
        {
          id: TODO_1_ID,
          title: 'Gửi báo giá đợt 2',
          priority: 1,
          tags: [],
          dueOn: '2026-08-19',
          dueTime: null,
          timeZone: 'Asia/Ho_Chi_Minh',
          group: 'overdue',
          overdue: true,
          stepsDone: 0,
          stepsTotal: 0,
          hasRecurrence: false,
          tainted: false,
          revision: 2,
        },
      ],
      tasks: [
        {
          id: TASK_1_ID,
          title: 'Chốt nghiệm thu giai đoạn 1',
          status: 'in_progress',
          due: '2026-08-20T10:00:00.000Z',
          group: 'today',
          overdue: false,
          tainted: false,
          stepsDone: 0,
          stepsTotal: 0,
          projectId: PROJECT_1_ID,
          projectName: 'Dự án Alpha',
        },
      ],
      onboardingPacks: [],
    };

    const localWrapup = buildLocalDeterministicEodWrapup({
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      timeZone: 'Asia/Ho_Chi_Minh',
      language: 'vi',
      todayIso: '2026-08-20',
      myWorkSnapshot: myWork,
      todayMinutes: 210,
      pendingTimeCount: 1,
    });
    expect(localWrapup.ai).toBe('local');
    expect(localWrapup.tainted).toBe(false);
    // Disjoint counts: 1 non-overdue due today + 1 overdue
    expect(localWrapup.counts.unfinishedToday).toBe(1);
    expect(localWrapup.counts.overdue).toBe(1);
    expect(localWrapup.unfinished.map((item) => item.id)).toEqual([TODO_1_ID, TASK_1_ID]);
    expect(localWrapup.standupDraft).toContain('3,50 giờ');

    // Missing My Work cache reports unavailable task data rather than "all clear"
    const missingMyWorkEn = buildLocalDeterministicEodWrapup({
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      timeZone: 'Asia/Ho_Chi_Minh',
      language: 'en',
      todayIso: '2026-08-20',
      myWorkSnapshot: null,
      todayMinutes: 0,
      pendingTimeCount: 0,
    });
    expect(missingMyWorkEn.summary).toContain('unavailable');
    expect(missingMyWorkEn.standupDraft).toBe('');
    expect(missingMyWorkEn.standupDraft).not.toContain('All scheduled items for today are clear');

    const missingMyWorkWithHours = buildLocalDeterministicEodWrapup({
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      timeZone: 'Asia/Ho_Chi_Minh',
      language: 'en',
      todayIso: '2026-08-20',
      myWorkSnapshot: null,
      todayMinutes: 120,
      pendingTimeCount: 0,
    });
    expect(missingMyWorkWithHours.summary).toContain('2.00h');
    expect(missingMyWorkWithHours.standupDraft).toContain('Logged today: 2.00h');
    expect(missingMyWorkWithHours.standupDraft).not.toContain('All scheduled items for today are clear');

    // loadDailyReviewFromServer handles MODULE_OFF cleanly
    const moduleOffClient: EodWrapupClient = {
      notes: {
        dailyReview: vi.fn().mockRejectedValue({ code: 'MODULE_OFF', status: 403 }),
      },
    };
    const outcome = await loadDailyReviewFromServer({
      client: moduleOffClient,
      timeZone: 'Asia/Ho_Chi_Minh',
      date: '2026-08-20',
      language: 'vi',
    });
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.kind).toBe('module-disabled');
  });

  it('aggregates draft timesheets, guards against running timers, submits with idempotencyKey, and rolls over items cleanly', async () => {
    const summaryClean = extractTimesheetEodSummary(makeWeeklyGrid({ includeRunning: false }), '2026-08-20');
    expect(summaryClean.todayMinutes).toBe(210);
    expect(summaryClean.draftEntryIds).toEqual([ENTRY_DRAFT_1]);
    expect(summaryClean.hasRunningTimer).toBe(false);
    expect(
      canSubmitDraftTimesheet({
        draftEntryIds: summaryClean.draftEntryIds,
        isTimerRunning: false,
        isOfflineOrReadOnly: false,
      }),
    ).toBe(true);

    // Running timer excludes running entry and disables submission
    const summaryRunning = extractTimesheetEodSummary(makeWeeklyGrid({ includeRunning: true }), '2026-08-20');
    expect(summaryRunning.draftEntryIds).toEqual([ENTRY_DRAFT_1]);
    expect(summaryRunning.hasRunningTimer).toBe(true);
    expect(
      canSubmitDraftTimesheet({
        draftEntryIds: summaryRunning.draftEntryIds,
        isTimerRunning: true,
        isOfflineOrReadOnly: false,
      }),
    ).toBe(false);
    expect(
      canSubmitDraftTimesheet({
        draftEntryIds: summaryClean.draftEntryIds,
        isTimerRunning: false,
        isOfflineOrReadOnly: true,
      }),
    ).toBe(false);

    const batchSubmit = vi.fn().mockResolvedValue({
      submittedCount: 1,
      entryIds: [ENTRY_DRAFT_1],
      submittedAt: '2026-08-20T10:30:00.000Z',
    });
    const reschedule = vi.fn().mockResolvedValue({ updated: 1, todoIds: [TODO_1_ID] });
    const taskUpdate = vi.fn().mockResolvedValue({ taskId: TASK_1_ID, revision: 5 });
    const eodClient: EodWrapupClient = {
      projects: { timesheet: { batchSubmit } },
      notes: { todos: { reschedule } },
      tasks: { update: taskUpdate },
    };

    const submitOutcome = await submitDraftTimesheetOnServer({
      client: eodClient,
      entryIds: summaryClean.draftEntryIds,
      timeZone: 'Asia/Ho_Chi_Minh',
      crypto: counterCrypto(),
    });
    expect(submitOutcome.ok).toBe(true);
    expect(batchSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        entryIds: [ENTRY_DRAFT_1],
        timeZone: 'Asia/Ho_Chi_Minh',
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      }),
    );

    // Chunks >200 draft entries into <=200-ID batches with distinct idempotency keys
    const manyIds = Array.from({ length: MAX_TIMESHEET_BATCH_SUBMIT_IDS + 5 }, (_, idx) =>
      `01950000-0000-7000-8000-${String(idx + 1).padStart(12, '0')}`,
    );
    const chunkedBatchSubmit = vi.fn().mockImplementation(async (input: { entryIds: string[] }) => ({
      submittedCount: input.entryIds.length,
      entryIds: input.entryIds,
      submittedAt: '2026-08-20T10:35:00.000Z',
    }));
    const onBatchSubmitted = vi.fn();
    const chunkedOutcome = await submitDraftTimesheetOnServer({
      client: { projects: { timesheet: { batchSubmit: chunkedBatchSubmit } } },
      entryIds: manyIds,
      timeZone: 'Asia/Ho_Chi_Minh',
      crypto: counterCrypto(),
      onBatchSubmitted,
    });
    expect(chunkedOutcome.ok).toBe(true);
    if (chunkedOutcome.ok) {
      expect(chunkedOutcome.value.submittedCount).toBe(MAX_TIMESHEET_BATCH_SUBMIT_IDS + 5);
      expect(chunkedOutcome.value.entryIds).toHaveLength(MAX_TIMESHEET_BATCH_SUBMIT_IDS + 5);
    }
    expect(chunkedBatchSubmit).toHaveBeenCalledTimes(2);
    expect(chunkedBatchSubmit.mock.calls[0]?.[0]?.entryIds).toHaveLength(MAX_TIMESHEET_BATCH_SUBMIT_IDS);
    expect(chunkedBatchSubmit.mock.calls[1]?.[0]?.entryIds).toHaveLength(5);
    expect(chunkedBatchSubmit.mock.calls[0]?.[0]?.idempotencyKey).not.toBe(
      chunkedBatchSubmit.mock.calls[1]?.[0]?.idempotencyKey,
    );
    expect(onBatchSubmitted).toHaveBeenCalledTimes(2);

    // Viewer role is strictly forbidden from rolling over items
    const viewerBlocked = await rolloverEodItemOnServer({
      client: eodClient,
      role: 'viewer',
      item: { id: TODO_1_ID, kind: 'todo', suggestedDueOn: '2026-08-21', revision: 3 },
      timeZone: 'Asia/Ho_Chi_Minh',
      crypto: counterCrypto(),
    });
    expect(viewerBlocked.ok).toBe(false);
    expect(!viewerBlocked.ok && viewerBlocked.kind).toBe('forbidden');
    expect(reschedule).not.toHaveBeenCalled();

    // Rollover todo -> notes.todos.reschedule
    const todoRollover = await rolloverEodItemOnServer({
      client: eodClient,
      role: 'member',
      item: { id: TODO_1_ID, kind: 'todo', suggestedDueOn: '2026-08-21', revision: 3 },
      timeZone: 'Asia/Ho_Chi_Minh',
      crypto: counterCrypto(),
    });
    expect(todoRollover.ok).toBe(true);
    expect(reschedule).toHaveBeenCalledWith({
      todoIds: [TODO_1_ID],
      dueOn: '2026-08-21',
      expectedRevision: 3,
    });

    // Rollover task -> tasks.update with due ISO, expectedRevision, and idempotencyKey
    const taskRollover = await rolloverEodItemOnServer({
      client: eodClient,
      role: 'member',
      item: { id: TASK_1_ID, kind: 'task', suggestedDueOn: '2026-08-21', revision: 4 },
      timeZone: 'Asia/Ho_Chi_Minh',
      crypto: counterCrypto(),
    });
    expect(taskRollover.ok).toBe(true);
    expect(taskUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: TASK_1_ID,
        expectedRevision: 4,
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      }),
    );

    // Snapshot patching removes rolled-over item with disjoint overdue vs due-today counts
    const eodSnap: CachedTeamworkEodSnapshot = { v: 1, ...makeCachedEod() };
    const patchedAfterOverdue = applyEodItemRolledOverToSnapshot(eodSnap, TODO_1_ID, 'todo');
    expect(patchedAfterOverdue.unfinished.map((item) => item.id)).toEqual([TASK_1_ID]);
    expect(patchedAfterOverdue.counts.unfinishedToday).toBe(1);
    expect(patchedAfterOverdue.counts.overdue).toBe(0);
    const patchedAfterTodayTask = applyEodItemRolledOverToSnapshot(patchedAfterOverdue, TASK_1_ID, 'task');
    expect(patchedAfterTodayTask.unfinished).toEqual([]);
    expect(patchedAfterTodayTask.counts.unfinishedToday).toBe(0);
    expect(patchedAfterTodayTask.counts.overdue).toBe(0);

    const myWork: CachedMyWorkSnapshot = {
      v: 1,
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      timeZone: 'Asia/Ho_Chi_Minh',
      savedAt: 1_750_000_000_000,
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
      todos: [],
      tasks: [
        {
          id: TASK_1_ID,
          title: 'Chốt nghiệm thu',
          status: 'in_progress',
          due: '2026-08-20T10:00:00.000Z',
          group: 'today',
          overdue: false,
          tainted: false,
          stepsDone: 0,
          stepsTotal: 0,
          projectId: PROJECT_1_ID,
          projectName: 'Dự án Alpha',
        },
      ],
      onboardingPacks: [],
    };
    const patchedMyWork = applyTaskDueUpdatedToMyWorkSnapshot(
      myWork,
      TASK_1_ID,
      '2026-08-21T16:59:59.000Z',
      '2026-08-21',
      '2026-08-20',
    );
    expect(patchedMyWork.tasks[0]?.group).toBe('next7');
    expect(patchedMyWork.tasks[0]?.overdue).toBe(false);

    // Standup message appends logged hours without duplicating
    const msgEn = buildStandupShareMessage({
      standupDraft: 'Finished 2 items today.',
      todayMinutes: 150,
      locale: 'en',
    });
    expect(msgEn).toBe('Finished 2 items today.\nLogged today: 2.50h');
    expect(
      buildStandupShareMessage({
        standupDraft: msgEn,
        todayMinutes: 150,
        locale: 'en',
      }),
    ).toBe(msgEn);
    expect(
      buildStandupShareMessage({
        standupDraft: 'No hours logged.',
        todayMinutes: 0,
        locale: 'en',
      }),
    ).toBe('No hours logged.');
  });

  it('enforces (serverUrl, orgId, userId, date) isolation, UTF-8 <=1600 B chunking, epoch guard, and full wipes', async () => {
    const store = memoryStore();
    const cache = createTeamworkEodCache(store);

    const longSummary = 'Tổng kết tiến độ dự án tiếng Việt có dấu đầy đủ. '.repeat(20);
    const longStandup = 'Báo cáo cuối ngày tiếng Việt có dấu đầy đủ cho nhóm dự án. '.repeat(30);
    const saved = await cache.save(
      makeCachedEod({
        summary: longSummary,
        standupDraft: longStandup,
      }),
    );
    expect(saved).toBe(true);

    // Every stored chunk must stay <= MAX_EOD_CACHE_CHUNK_BYTES UTF-8 bytes
    let chunkCount = 0;
    for (const [key, value] of store.data.entries()) {
      if (key.startsWith('ludy.teamwork.eod.v1.')) {
        chunkCount += 1;
        expect(Buffer.byteLength(value, 'utf8')).toBeLessThanOrEqual(MAX_EOD_CACHE_CHUNK_BYTES);
      }
    }
    expect(chunkCount).toBeGreaterThan(1);

    // Same scope loads cleanly
    const loaded = await cache.load({
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      userId: USER_1_ID,
      date: '2026-08-20',
    });
    expect(loaded?.summary).toBe(longSummary.trim());
    expect(loaded?.standupDraft).toBe(longStandup.trim());

    // Verified slug lookup works for same org+user+date, rejects mismatched org/user/date
    expect(
      await cache.loadByVerifiedSlug(SERVER, 'acme-co', USER_1_ID, '2026-08-20'),
    ).not.toBeNull();
    expect(
      await cache.load({ serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID, date: '2026-08-20' }),
    ).toBeNull();
    expect(
      await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_2_ID, date: '2026-08-20' }),
    ).toBeNull();
    expect(
      await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID, date: '2026-08-21' }),
    ).toBeNull();

    // Monotonic epoch guard prevents stale in-flight save after clear()
    const staleEpoch = cache.epoch();
    await cache.clear();
    expect(cache.epoch()).toBeGreaterThan(staleEpoch);
    const staleSave = await cache.save(makeCachedEod(), { expectedEpoch: staleEpoch });
    expect(staleSave).toBe(false);
    expect(
      await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID, date: '2026-08-20' }),
    ).toBeNull();

    // wipeLocalMobileData & disconnectDeviceAndWipe clear teamworkEodCache
    await cache.save(makeCachedEod());
    const clearEodSpy = vi.fn(() => cache.clear());
    await wipeLocalMobileData({
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn().mockResolvedValue(undefined),
      clearContactsCache: vi.fn().mockResolvedValue(undefined),
      clearConversationsCache: vi.fn().mockResolvedValue(undefined),
      clearMeetingsCache: vi.fn().mockResolvedValue(undefined),
      clearCaptureQueue: vi.fn().mockResolvedValue(undefined),
      clearTeamworkEodCache: clearEodSpy,
      clearDeploymentAi: vi.fn(),
    });
    expect(clearEodSpy).toHaveBeenCalledTimes(1);

    await cache.save(makeCachedEod());
    const clearEodDisconnectSpy = vi.fn(() => cache.clear());
    await disconnectDeviceAndWipe({
      signOut: vi.fn().mockResolvedValue(undefined),
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn().mockResolvedValue(undefined),
      clearContactsCache: vi.fn().mockResolvedValue(undefined),
      clearConversationsCache: vi.fn().mockResolvedValue(undefined),
      clearMeetingsCache: vi.fn().mockResolvedValue(undefined),
      clearCaptureQueue: vi.fn().mockResolvedValue(undefined),
      clearTeamworkEodCache: clearEodDisconnectSpy,
      clearDeploymentAi: vi.fn(),
    });
    expect(clearEodDisconnectSpy).toHaveBeenCalledTimes(1);

    // Source wiring checks for App.tsx and AccountPrivacyScreen.tsx
    const appSource = readFileSync(join(import.meta.dirname, '..', 'src', 'App.tsx'), 'utf8');
    expect(appSource).toContain('teamworkEodCache.clear()');
    expect(appSource).toContain('clearTeamworkEodCache');
    const privacySource = readFileSync(
      join(import.meta.dirname, '..', 'src', 'screens', 'account', 'AccountPrivacyScreen.tsx'),
      'utf8',
    );
    expect(privacySource).toContain('clearTeamworkEodCache');
  });

  it('maintains VI/EN parity, zero em/en dashes, and strict @Vy brand compliance on all new keys', () => {
    const newKeys = Object.keys(TEAMWORK_MESSAGES_VI).filter(
      (key) => key.startsWith('teamwork.share.') || key.startsWith('teamwork.eod.'),
    );
    expect(newKeys.length).toBeGreaterThan(50);

    for (const key of newKeys) {
      const viText = (TEAMWORK_MESSAGES_VI as Record<string, string>)[key] ?? '';
      const enText = (TEAMWORK_MESSAGES_EN as Record<string, string>)[key] ?? '';
      expect(viText.trim(), `vi:${key}`).not.toBe('');
      expect(enText.trim(), `en:${key}`).not.toBe('');
      expect(viText, `vi:${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enText, `en:${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viText.match(/\{\w+\}/g)?.sort() ?? [], `placeholders:${key}`).toEqual(
        enText.match(/\{\w+\}/g)?.sort() ?? [],
      );
      // Brand policy: strictly @Vy, never coworker chat or "trợ lý"/"assistant"
      expect(viText, `brand-vi:${key}`).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)|trợ lý/i);
      expect(enText, `brand-en:${key}`).not.toMatch(/Ask\s+(Ly|Uy|Dy|My|Ty)|\bassistant\b/i);
      expect((MESSAGES.vi as Record<string, string>)[key]).toBe(viText);
      expect((MESSAGES.en as Record<string, string>)[key]).toBe(enText);
    }
  });
});
