// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit tests for Mobile Meetings Slice 3t (#9741, Refs #4889):
// Post-meeting follow-up email composer & reply tracking, eligibility/taint guards,
// recipient/outsider cap & deduplication, safety-gate enforcement (confirmUnpublished,
// confirmedOutsiders, confirmRepeat, reviewed taint gate, factsKey, idempotencyKey),
// deterministic plain-text email fallback (zero UUID leaks), AI-off skip guards,
// reply-check truncation notices, tenant cache isolation, and VI/EN i18n parity.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  generateMeetingFollowupNote,
  loadMeetingFollowupDraft,
  loadMeetingFollowupNoteStatus,
  loadMeetingFollowupReplies,
  loadMeetingFollowupReplyStatus,
  requestMeetingFollowupWording,
  runMeetingFollowupReplyCheck,
  sendMeetingFollowup,
} from '../src/screens/meetings/actions.ts';
import {
  addFollowupExtraRecipient,
  bilingualAfterFollowupLoadError,
  buildFollowupSendPayload,
  buildOfflineFollowupFallbackText,
  buildPersonalNoteStarter,
  canOpenMeetingFollowup,
  canShowFollowupReplies,
  classifyFollowupRecipients,
  clearRevokedMeetingsQueries,
  evictNotFoundMeetingQueries,
  extractOptionalFollowupEstimate,
  FOLLOWUP_RECIPIENTS_MAX,
  followupNoteStateKey,
  followupReplyCutNotices,
  followupReplyRunErrorCodeKey,
  followupWordingStateKey,
  formatFollowupPlainTextEmail,
  invalidateMeetingQueriesAfterRedaction,
  normalizeFollowupEmail,
  safeMeetingErrorKey,
  sanitizeFollowupDraft,
  stageAfterFollowupLoadError,
  summarizeFollowupReplies,
  versionAfterFollowupLoadError,
  type MeetingActionItem,
  type MeetingFollowupDraft,
  type MeetingFollowupRecipient,
  type MeetingFollowupReplies,
  type MeetingResults,
  type OrgMemberSummary,
} from '../src/screens/meetings/model.ts';
import { SERVER } from './helpers.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const RESULT_1 = '00000000-0000-4000-8000-000000000301';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';
const CONV_1 = '00000000-0000-4000-8000-000000000501';
const BATCH_1 = '00000000-0000-4000-8000-000000000601';
const IDEMP_1 = '00000000-0000-4000-8000-000000000701';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const ORG_MEMBERS: OrgMemberSummary[] = [
  { userId: USER_1, displayName: 'Minh An', email: 'an@example.com', role: 'owner' },
  { userId: USER_2, displayName: 'Thanh Bình', email: 'binh@example.com', role: 'member' },
];

function makeActionItem(overrides: Partial<MeetingActionItem> = {}): MeetingActionItem {
  return {
    id: ITEM_1,
    stage: 'published',
    status: 'suggested',
    title: 'Gửi hợp đồng bản cuối cho khách hàng',
    who: 'Minh An',
    whoUserId: USER_1,
    when: 'thứ Sáu',
    whenDate: '2026-12-25',
    transcriptSeconds: 90,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [],
    clean: true,
    suggestion: null,
    ...overrides,
  };
}

function makeResults(overrides: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_1,
    isRecorder: true,
    draft: null,
    published: {
      id: RESULT_1,
      feature: 'manual',
      stage: 'published',
      summary: 'Chốt kế hoạch triển khai quý 4 với khách hàng.',
      decisions: ['Thống nhất ký hợp đồng trước 25/12/2026.'],
      tainted: false,
    },
    items: [makeActionItem()],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...overrides,
  };
}

function makeSuggestedRecipients(): MeetingFollowupRecipient[] {
  return [
    {
      kind: 'party',
      id: USER_2,
      name: 'Anh Nam',
      email: 'nam@example.org',
      alreadySent: false,
    },
    {
      kind: 'attendee',
      id: USER_1,
      name: 'Chị Lan',
      email: 'lan@example.com',
      alreadySent: true,
    },
  ];
}

function makeDraft(overrides: Partial<MeetingFollowupDraft> = {}): MeetingFollowupDraft {
  return {
    meetingId: MEETING_1,
    lang: 'vi',
    org: 'Công ty Minh An',
    stage: 'published',
    hasPublished: true,
    hasDraft: false,
    availableVersions: ['en'],
    factsKey: 'facts-key-v1',
    facts: {
      summary: 'Chốt tiến độ giao hàng tháng 12.',
      decisions: ['Áp dụng gói tiêu chuẩn'],
      items: [{ title: 'Gửi hợp đồng bản cuối', who: 'Minh An', when: '25/12/2026' }],
    },
    words: {
      subject: 'Tóm tắt cuộc họp 18/12/2026',
      greeting: 'Xin chào,',
      lead: 'Cảm ơn bạn đã dành thời gian cho cuộc họp.',
      closing: 'Nếu có điều gì chưa đúng, bạn hãy báo lại.',
    },
    recipients: makeSuggestedRecipients(),
    sendsLeft: 3,
    ...overrides,
  };
}

function makeDomainError(code: string, status = 422, retryAfterSeconds?: number): Error {
  return Object.assign(new Error(code), {
    code,
    status,
    ...(retryAfterSeconds !== undefined ? { data: { retryAfterSeconds } } : {}),
  });
}

describe('Slice 3t - Eligibility and recorder-only guards', () => {
  it('enforces recorder-only, non-viewer, published or reviewed/manual draft eligibility and blocks unreviewed AI drafts', () => {
    const base = {
      isRecorder: true,
      role: 'member' as const,
      isModuleDisabled: false,
      isNotFound: false,
      isAuthError: false,
      resultsRestricted: false,
      accessRevoked: false,
      results: makeResults(),
    };

    expect(canOpenMeetingFollowup(base)).toBe(true);
    expect(canOpenMeetingFollowup({ ...base, isRecorder: false })).toBe(false);
    expect(canOpenMeetingFollowup({ ...base, role: 'viewer' })).toBe(false);
    expect(canOpenMeetingFollowup({ ...base, accessRevoked: true })).toBe(false);
    expect(canOpenMeetingFollowup({ ...base, resultsRestricted: true })).toBe(false);

    // Reviewed/manual unpublished draft is eligible for the recorder.
    const manualDraft = makeResults({
      published: null,
      draft: {
        id: RESULT_1,
        feature: 'manual',
        stage: 'draft',
        summary: 'Bản nháp do người ghi biên bản tự viết.',
        decisions: [],
        tainted: false,
      },
      items: [makeActionItem({ stage: 'draft', tainted: false })],
    });
    expect(canOpenMeetingFollowup({ ...base, results: manualDraft })).toBe(true);

    // Unreviewed AI-tainted unpublished draft is strictly blocked.
    const unreviewedDraft = makeResults({
      published: null,
      draft: {
        id: RESULT_1,
        feature: 'meetings.summary',
        stage: 'draft',
        summary: 'Bản nháp Vy chưa đọc.',
        decisions: [],
        tainted: true,
      },
      items: [],
    });
    expect(canOpenMeetingFollowup({ ...base, results: unreviewedDraft })).toBe(false);

    const unreviewedDraftItem = makeResults({
      published: null,
      draft: null,
      items: [makeActionItem({ stage: 'draft', tainted: true })],
    });
    expect(canOpenMeetingFollowup({ ...base, results: unreviewedDraftItem })).toBe(false);

    // Reply tracking card is strictly recorder-only and non-viewer.
    expect(
      canShowFollowupReplies({
        isRecorder: true,
        role: 'owner',
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
        accessRevoked: false,
      }),
    ).toBe(true);
    expect(
      canShowFollowupReplies({
        isRecorder: false,
        role: 'owner',
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
        accessRevoked: false,
      }),
    ).toBe(false);
    expect(
      canShowFollowupReplies({
        isRecorder: true,
        role: 'viewer',
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
        accessRevoked: false,
      }),
    ).toBe(false);
  });
});

describe('Slice 3t - Recipient & outsider validation, deduplication, and 20-recipient cap', () => {
  it('validates single RFC 5322 email addresses and rejects lists or malformed values', () => {
    expect(normalizeFollowupEmail('  Nam.Nguyen+1@Example.COM ')).toBe('nam.nguyen+1@example.com');
    expect(normalizeFollowupEmail('a@x.test,b@y.test')).toBeNull();
    expect(normalizeFollowupEmail('Name <a@x.test>')).toBeNull();
    expect(normalizeFollowupEmail('bad@localhost')).toBeNull();
    expect(normalizeFollowupEmail('')).toBeNull();
  });

  it('deduplicates suggested and manual recipients and enforces FOLLOWUP_RECIPIENTS_MAX = 20', () => {
    const suggested = makeSuggestedRecipients();

    // Re-adding a suggested email selects it without duplicating into extra.
    const reAddSuggested = addFollowupExtraRecipient({
      rawEmail: 'NAM@EXAMPLE.ORG',
      suggested,
      extra: [],
      chosen: [],
    });
    expect(reAddSuggested.ok).toBe(true);
    if (reAddSuggested.ok) {
      expect(reAddSuggested.wasSuggested).toBe(true);
      expect(reAddSuggested.extra).toEqual([]);
      expect(reAddSuggested.chosen).toEqual(['nam@example.org']);
    }

    // Adding an outsider email appends to extra & chosen.
    const addedOutsider = addFollowupExtraRecipient({
      rawEmail: '  ngoai@example.net ',
      suggested,
      extra: [],
      chosen: ['nam@example.org'],
    });
    expect(addedOutsider.ok).toBe(true);
    if (addedOutsider.ok) {
      expect(addedOutsider.wasSuggested).toBe(false);
      expect(addedOutsider.extra).toEqual(['ngoai@example.net']);
      expect(addedOutsider.chosen).toEqual(['nam@example.org', 'ngoai@example.net']);
    }

    // Rejects invalid email.
    expect(
      addFollowupExtraRecipient({
        rawEmail: 'invalid@@email',
        suggested,
        extra: [],
        chosen: [],
      }),
    ).toEqual({ ok: false, reason: 'invalid-email' });

    // Enforces 20-recipient maximum cap.
    const twenty = Array.from({ length: FOLLOWUP_RECIPIENTS_MAX }, (_, idx) => `u${idx}@example.test`);
    expect(
      addFollowupExtraRecipient({
        rawEmail: 'overflow@example.test',
        suggested: [],
        extra: twenty,
        chosen: twenty,
      }),
    ).toEqual({ ok: false, reason: 'limit-reached' });
  });

  it('classifies outsiders, confirmed outsiders, and already-sent repeats accurately', () => {
    const classified = classifyFollowupRecipients({
      suggested: makeSuggestedRecipients(),
      chosenEmails: [
        'nam@example.org',
        'lan@example.com',
        'an@example.com',
        'outsider1@example.net',
        'outsider2@example.net',
        'OUTSIDER1@EXAMPLE.NET',
      ],
      confirmedOutsiderEmails: ['outsider1@example.net'],
      recorderEmail: 'an@example.com',
    });

    expect(classified.picked).toEqual([
      'nam@example.org',
      'lan@example.com',
      'an@example.com',
      'outsider1@example.net',
      'outsider2@example.net',
    ]);
    expect(classified.outsiders).toEqual(['outsider1@example.net', 'outsider2@example.net']);
    expect(classified.confirmedOutsiders).toEqual(['outsider1@example.net']);
    expect(classified.unconfirmedOutsiders).toEqual(['outsider2@example.net']);
    expect(classified.repeats.map((r) => r.email)).toEqual(['lan@example.com']);
    expect(classified.overLimit).toBe(false);
  });

  it('treats a suggested reader flagged as outside the company domain as an outsider that needs its own tick, and a linked contact as none (#12169)', () => {
    const suggested: MeetingFollowupRecipient[] = [
      { kind: 'attendee', id: USER_2, name: 'Anh Nam', email: 'nam@client.test', alreadySent: false, external: true },
      { kind: 'party', id: USER_1, name: 'Công ty Khách', email: 'khach@client.test', alreadySent: false, external: true },
      { kind: 'attendee', id: USER_1, name: 'Chị Lan', email: 'lan@example.com', alreadySent: false, external: false },
      { kind: 'attendee', id: USER_1, name: 'Chị Hoa', email: 'hoa@example.com', alreadySent: false },
    ];
    const chosenEmails = ['nam@client.test', 'khach@client.test', 'lan@example.com', 'hoa@example.com'];
    const open = classifyFollowupRecipients({ suggested, chosenEmails, confirmedOutsiderEmails: [], recorderEmail: 'an@example.com' });
    expect(open.outsiders).toEqual(['nam@client.test']);
    expect(open.unconfirmedOutsiders).toEqual(['nam@client.test']);
    // The tick of another address does not cover it; its own tick does, in any case.
    const other = classifyFollowupRecipients({ suggested, chosenEmails, confirmedOutsiderEmails: ['khach@client.test'], recorderEmail: 'an@example.com' });
    expect(other.unconfirmedOutsiders).toEqual(['nam@client.test']);
    const ticked = classifyFollowupRecipients({ suggested, chosenEmails, confirmedOutsiderEmails: ['NAM@Client.test'], recorderEmail: 'an@example.com' });
    expect(ticked.confirmedOutsiders).toEqual(['nam@client.test']);
    expect(ticked.unconfirmedOutsiders).toEqual([]);
    // The recorder's own address needs none, even when the server flagged it.
    const own = classifyFollowupRecipients({
      suggested: [{ kind: 'attendee', id: USER_1, name: 'An', email: 'an@gmail.test', alreadySent: false, external: true }],
      chosenEmails: ['an@gmail.test'],
      confirmedOutsiderEmails: [],
      recorderEmail: 'an@gmail.test',
    });
    expect(own.outsiders).toEqual([]);
  });

  it('keeps the flag of a suggested recipient when the draft is read, and only a true flag', () => {
    const draft = sanitizeFollowupDraft(
      {
        meetingId: MEETING_1,
        lang: 'vi',
        org: 'Công ty Tiên Phong',
        factsKey: 'k',
        facts: { summary: 'Chốt báo giá.', decisions: [], items: [] },
        words: { subject: 'Tóm tắt', greeting: 'Xin chào,', lead: 'Cảm ơn.', closing: 'Cảm ơn.' },
        recipients: [
          { kind: 'party', id: USER_2, name: 'Anh Nam', email: 'nam@client.test', alreadySent: false, external: true },
          { kind: 'attendee', id: USER_1, name: 'Chị Lan', email: 'lan@example.com', alreadySent: false, external: 'yes' },
          { kind: 'attendee', id: USER_1, name: 'Chị Hoa', email: 'hoa@example.com', alreadySent: false },
        ],
        sendsLeft: 3,
      },
      MEETING_1,
    );
    expect(draft.recipients.map((r) => [r.email, r.external])).toEqual([
      ['nam@client.test', true],
      ['lan@example.com', undefined],
      ['hoa@example.com', undefined],
    ]);
  });
});

describe('Slice 3t - Safety-gate enforcement in buildFollowupSendPayload', () => {
  const baseSendInput = () => {
    const draft = makeDraft();
    return {
      meetingId: MEETING_1,
      style: 'structured' as const,
      stage: 'published' as const,
      factsKey: draft.factsKey,
      subject: draft.words.subject,
      greeting: draft.words.greeting,
      lead: draft.words.lead,
      closing: draft.words.closing,
      body: buildPersonalNoteStarter(draft),
      fromVy: false,
      reviewed: false,
      confirmUnpublished: false,
      suggestedRecipients: draft.recipients,
      recipients: ['nam@example.org'],
      confirmedOutsiders: [],
      confirmRepeat: false,
      sendsLeft: 3,
      idempotencyKey: IDEMP_1,
    };
  };

  it('enforces confirmUnpublished, confirmedOutsiders, confirmRepeat, Vy reviewed taint gate, factsKey, and cap', () => {
    // 1. Unpublished draft requires confirmUnpublished: true
    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        stage: 'draft',
        confirmUnpublished: false,
      }),
    ).toEqual({ ok: false, reason: 'followup-unpublished-unconfirmed' });

    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        stage: 'draft',
        confirmUnpublished: true,
      }).ok,
    ).toBe(true);

    // 2. Unconfirmed outsider is blocked until ticked in confirmedOutsiders
    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        recipients: ['nam@example.org', 'khachmoi@example.net'],
        confirmedOutsiders: [],
      }),
    ).toEqual({ ok: false, reason: 'followup-outsider-unconfirmed' });

    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        recipients: ['nam@example.org', 'khachmoi@example.net'],
        confirmedOutsiders: ['khachmoi@example.net'],
      }).ok,
    ).toBe(true);

    // 3. Repeat recipient (or server ALREADY_SENT flag) requires confirmRepeat: true
    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        recipients: ['lan@example.com'],
        confirmRepeat: false,
      }),
    ).toEqual({ ok: false, reason: 'followup-already-sent' });

    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        requireRepeatConfirm: true,
        confirmRepeat: false,
      }),
    ).toEqual({ ok: false, reason: 'followup-already-sent' });

    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        recipients: ['lan@example.com'],
        confirmRepeat: true,
      }).ok,
    ).toBe(true);

    // 4. Vy tainted wording/note requires explicit reviewed: true
    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        fromVy: true,
        reviewed: false,
      }),
    ).toEqual({ ok: false, reason: 'followup-not-reviewed' });

    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        fromVy: true,
        reviewed: true,
      }).ok,
    ).toBe(true);

    // 5. Missing factsKey or invalid idempotencyKey blocked
    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        factsKey: '   ',
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        idempotencyKey: 'not-a-uuid',
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    // 6. Bilingual with personal_note or draft blocked
    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        style: 'personal_note',
        bilingual: true,
      }),
    ).toEqual({ ok: false, reason: 'followup-bilingual-style' });

    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        stage: 'draft',
        confirmUnpublished: true,
        versionLanguage: 'en',
      }),
    ).toEqual({ ok: false, reason: 'followup-version-stage' });

    // 7. Sends left === 0 blocked
    expect(
      buildFollowupSendPayload({
        ...baseSendInput(),
        sendsLeft: 0,
      }),
    ).toEqual({ ok: false, reason: 'followup-limit' });
  });
});

describe('Slice 3t - Deterministic plain-text email fallback formatting (zero raw UUID leaks)', () => {
  it('formats structured, bilingual, personal-note, and offline fallback text without UUIDs or em dashes', () => {
    const draft = makeDraft({
      secondary: {
        lang: 'en',
        facts: {
          summary: `Agreed timeline for ${MEETING_1}.`,
          decisions: ['Sign by Friday'],
          items: [{ title: `Deliver quote ${ITEM_1}`, who: 'Minh An', when: '2026-12-25' }],
        },
      },
    });

    const structuredText = formatFollowupPlainTextEmail({
      style: 'structured',
      lang: 'vi',
      subject: `Tóm tắt cuộc họp — ${MEETING_1}`,
      greeting: draft.words.greeting,
      lead: draft.words.lead,
      closing: draft.words.closing,
      facts: {
        ...draft.facts,
        summary: `Chốt tiến độ dự án ${USER_1} — quý 4.`,
      },
      secondary: draft.secondary,
    });

    expect(structuredText).toContain('Tiêu đề:');
    expect(structuredText).toContain('Tóm tắt:');
    expect(structuredText).toContain('Quyết định:');
    expect(structuredText).toContain('Việc cần làm:');
    expect(structuredText).toContain('--- English ---');
    expect(UUID_RE.test(structuredText)).toBe(false);
    expect(structuredText).not.toContain('—');

    const noteText = formatFollowupPlainTextEmail({
      style: 'personal_note',
      lang: 'vi',
      subject: 'Cảm ơn cuộc họp',
      noteBody: `Xin chào anh Nam, mã ${ITEM_1} đã chốt.`,
    });
    expect(noteText).toContain('Tiêu đề: Cảm ơn cuộc họp');
    expect(noteText).toContain('Xin chào anh Nam');
    expect(UUID_RE.test(noteText)).toBe(false);

    const offlineText = buildOfflineFollowupFallbackText({
      title: `Họp bán hàng ${MEETING_1}`,
      heldAtLabel: '18/12/2026',
      results: makeResults(),
      orgMembers: ORG_MEMBERS,
      locale: 'vi',
    });
    expect(offlineText).not.toBeNull();
    expect(UUID_RE.test(offlineText ?? '')).toBe(false);
    expect(offlineText).not.toContain('—');

    // Unreviewed AI draft never builds offline fallback text.
    const unreviewedOffline = buildOfflineFollowupFallbackText({
      title: 'Họp nháp AI',
      results: makeResults({
        published: null,
        draft: {
          id: RESULT_1,
          feature: 'meetings.summary',
          stage: 'draft',
          summary: 'Chưa duyệt',
          decisions: [],
          tainted: true,
        },
        items: [],
      }),
      locale: 'vi',
    });
    expect(unreviewedOffline).toBeNull();
  });
});

describe('Slice 3t - All 8 RPC action wrappers, AI-off skip guards, and domain errors', () => {
  it('skips all Vy follow-up RPCs completely when AI is turned off', async () => {
    let rpcCalls = 0;
    const client = {
      meetings: {
        followup: {
          wording: async () => {
            rpcCalls += 1;
            throw new Error('should not call wording when AI is off');
          },
          noteStatus: async () => {
            rpcCalls += 1;
            throw new Error('should not call noteStatus when AI is off');
          },
          note: async () => {
            rpcCalls += 1;
            throw new Error('should not call note when AI is off');
          },
          replyStatus: async () => {
            rpcCalls += 1;
            throw new Error('should not call replyStatus when AI is off');
          },
          replyCheck: async () => {
            rpcCalls += 1;
            throw new Error('should not call replyCheck when AI is off');
          },
        },
      },
    } as unknown as LudyClient;

    const wordingRes = await requestMeetingFollowupWording(
      { client },
      { meetingId: MEETING_1, role: 'owner', isRecorder: true, aiEnabled: false },
    );
    expect(wordingRes).toEqual({ ok: true, value: { ai: 'off', words: null } });

    const noteStatusRes = await loadMeetingFollowupNoteStatus(
      { client },
      { meetingId: MEETING_1, role: 'owner', isRecorder: true, aiEnabled: false },
    );
    expect(noteStatusRes).toEqual({
      ok: true,
      value: {
        status: { meetingId: MEETING_1, enabled: false, reason: 'off' },
        estimate: null,
      },
    });

    const noteRes = await generateMeetingFollowupNote(
      { client },
      { meetingId: MEETING_1, role: 'owner', isRecorder: true, aiEnabled: false },
    );
    expect(noteRes).toEqual({
      ok: true,
      value: { ai: 'off', errorCode: null, note: null, dropped: 0 },
    });

    const replyStatusRes = await loadMeetingFollowupReplyStatus(
      { client },
      { meetingId: MEETING_1, role: 'owner', isRecorder: true, aiEnabled: false },
    );
    expect(replyStatusRes).toEqual({
      ok: true,
      value: {
        status: { meetingId: MEETING_1, enabled: false, reason: 'off' },
        estimate: null,
      },
    });

    const replyCheckRes = await runMeetingFollowupReplyCheck(
      { client },
      { meetingId: MEETING_1, role: 'owner', isRecorder: true, aiEnabled: false },
    );
    expect(replyCheckRes).toEqual({ ok: false, reason: 'summary-off' });
    expect(rpcCalls).toBe(0);
  });

  it('enforces offline, viewer, non-recorder, and revoked-session guards across follow-up actions', async () => {
    let calls = 0;
    const client = {
      meetings: {
        followup: {
          draft: async () => {
            calls += 1;
            return makeDraft();
          },
          replies: async () => {
            calls += 1;
            return { meetingId: MEETING_1, recipients: [], inboxAccess: true, unverified: 0 };
          },
          send: async () => {
            calls += 1;
            return { meetingId: MEETING_1, batchId: BATCH_1, queued: 1, suppressed: 0 };
          },
        },
      },
    } as unknown as LudyClient;

    expect(
      await loadMeetingFollowupDraft(
        { client, isOffline: true },
        { meetingId: MEETING_1, role: 'owner', isRecorder: true },
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(
      await loadMeetingFollowupDraft(
        { client },
        { meetingId: MEETING_1, role: 'viewer', isRecorder: true },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });

    expect(
      await loadMeetingFollowupDraft(
        { client },
        { meetingId: MEETING_1, role: 'member', isRecorder: false },
      ),
    ).toEqual({ ok: false, reason: 'auth' });

    expect(
      await loadMeetingFollowupReplies(
        { client },
        { meetingId: MEETING_1, role: 'owner', isRecorder: true, accessRevoked: true },
      ),
    ).toEqual({ ok: false, reason: 'auth' });

    expect(
      await sendMeetingFollowup(
        { client },
        {
          meetingId: MEETING_1,
          style: 'structured',
          stage: 'published',
          factsKey: 'fk-1',
          subject: 'Test',
          greeting: 'Hi,',
          lead: 'Thanks.',
          closing: 'Regards.',
          fromVy: true,
          reviewed: false,
          confirmUnpublished: false,
          suggestedRecipients: makeSuggestedRecipients(),
          recipients: ['nam@example.org'],
          confirmedOutsiders: [],
          confirmRepeat: false,
          idempotencyKey: IDEMP_1,
          role: 'owner',
          isRecorder: true,
        },
      ),
    ).toEqual({ ok: false, reason: 'followup-not-reviewed' });

    expect(calls).toBe(0);
  });

  it('maps follow-up domain error codes and preserves STALE_FOLLOWUP / ALREADY_SENT / FOLLOWUP_REPLY_BUSY details', async () => {
    const cases: Array<[Error, string]> = [
      [makeDomainError('NO_PUBLISHED_SUMMARY', 409), 'followup-no-published'],
      [makeDomainError('NO_DRAFT_SUMMARY', 409), 'followup-no-draft'],
      [makeDomainError('STALE_FOLLOWUP', 409), 'followup-stale'],
      [makeDomainError('UNPUBLISHED_NOT_CONFIRMED', 409), 'followup-unpublished-unconfirmed'],
      [makeDomainError('FOLLOWUP_NOT_REVIEWED', 409), 'followup-not-reviewed'],
      [makeDomainError('FOLLOWUP_TEXT_INVALID', 422), 'followup-text-invalid'],
      [makeDomainError('FOLLOWUP_BILINGUAL_STYLE', 422), 'followup-bilingual-style'],
      [makeDomainError('RECIPIENT_INVALID', 422), 'followup-recipient-invalid'],
      [makeDomainError('TOO_MANY_RECIPIENTS', 422), 'followup-too-many-recipients'],
      [makeDomainError('RECIPIENT_NOT_CONFIRMED', 409), 'followup-outsider-unconfirmed'],
      [makeDomainError('FOLLOWUP_LIMIT', 429), 'followup-limit'],
      [makeDomainError('ALREADY_SENT', 409), 'followup-already-sent'],
      [makeDomainError('FOLLOWUP_TOO_LARGE', 422), 'followup-too-large'],
      [makeDomainError('MINUTES_VERSION_NOT_FOUND', 404), 'followup-version-not-found'],
      [makeDomainError('MINUTES_VERSION_STAGE', 422), 'followup-version-stage'],
      [makeDomainError('MINUTES_VERSION_INCOMPLETE', 409), 'followup-version-incomplete'],
      [makeDomainError('FOLLOWUP_REPLY_NO_INBOX', 403), 'followup-reply-no-inbox'],
      [makeDomainError('FOLLOWUP_REPLY_AUTO_DRAFT_OFF', 422), 'followup-reply-auto-draft-off'],
      [makeDomainError('FOLLOWUP_REPLY_BUSY', 429, 45), 'followup-reply-busy'],
    ];

    for (const [err, expectedReason] of cases) {
      const client = {
        meetings: {
          followup: {
            draft: async () => {
              throw err;
            },
          },
        },
      } as unknown as LudyClient;
      const res = await loadMeetingFollowupDraft(
        { client },
        { meetingId: MEETING_1, role: 'owner', isRecorder: true },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe(expectedReason);
        expect(typeof safeMeetingErrorKey(res.reason)).toBe('string');
        if (expectedReason === 'followup-reply-busy') {
          expect(res.retryAfterSeconds).toBe(45);
        }
      }
    }

    // Optional estimate extraction handles decimal strings cleanly
    expect(
      extractOptionalFollowupEstimate({
        meetingId: MEETING_1,
        enabled: true,
        reason: null,
        estimate: { inputTokens: 800, outputTokens: 200, cost: '125.50' },
      }),
    ).toEqual({ inputTokens: 800, outputTokens: 200, cost: '125.50' });
    expect(extractOptionalFollowupEstimate({ meetingId: MEETING_1, enabled: true, reason: null })).toBeNull();
  });
});

describe('Slice 3t - Reply tracking summary, cap notices, load fallbacks, and tenant cache isolation', () => {
  it('computes reply summaries, cap/truncation notices, and load-error fallback resets', () => {
    const replies: MeetingFollowupReplies = {
      meetingId: MEETING_1,
      inboxAccess: true,
      unverified: 2,
      recipients: [
        { address: 'nam@example.org', repliedAt: '2026-12-18T08:00:00.000Z', conversationId: CONV_1 },
        { address: 'lan@example.com', repliedAt: null, conversationId: null },
      ],
    };
    expect(summarizeFollowupReplies(replies)).toEqual({
      total: 2,
      repliedCount: 1,
      pendingCount: 1,
      unverifiedCount: 2,
      hasInboxAccess: true,
    });

    expect(
      followupReplyCutNotices({
        itemsCut: 3,
        repliesCut: 4,
        mailsCut: 12,
        repliesClipped: 2,
      }),
    ).toEqual([
      { kind: 'itemsCut', count: 3 },
      { kind: 'repliesCut', count: 4 },
      { kind: 'mailsCut', count: 12 },
      { kind: 'repliesClipped', count: 2 },
    ]);

    expect(stageAfterFollowupLoadError('draft', 'NO_DRAFT_SUMMARY')).toBeUndefined();
    expect(stageAfterFollowupLoadError('published', 'NO_DRAFT_SUMMARY')).toBe('published');
    expect(versionAfterFollowupLoadError('en', 'MINUTES_VERSION_INCOMPLETE')).toBeUndefined();
    expect(bilingualAfterFollowupLoadError(true, 'MINUTES_VERSION_NOT_FOUND')).toBe(false);

    for (const code of [
      'AI_BUDGET_EXHAUSTED',
      'AI_STOPPED',
      'FOLLOWUP_REPLY_TIMEOUT',
      'FOLLOWUP_REPLY_FAILED',
      'FOLLOWUP_REPLY_TOO_LONG',
      'FOLLOWUP_REPLY_BUSY',
      'FOLLOWUP_REPLY_UNPARSABLE',
      'FOLLOWUP_REPLY_AUTO_DRAFT_OFF',
      'FOLLOWUP_REPLY_NO_INBOX',
      'UNKNOWN_CODE',
      null,
    ]) {
      expect(MESSAGES.vi[followupReplyRunErrorCodeKey(code)]).toBeTruthy();
      expect(MESSAGES.en[followupReplyRunErrorCodeKey(code)]).toBeTruthy();
    }

    for (const st of ['used', 'off', 'busy', 'budget', 'failed'] as const) {
      expect(MESSAGES.vi[followupWordingStateKey(st)]).toBeTruthy();
    }
    for (const st of ['used', 'none', 'off', 'busy', 'budget', 'failed'] as const) {
      expect(MESSAGES.vi[followupNoteStateKey(st)]).toBeTruthy();
    }
  });

  it('isolates follow-up React Query caches by (serverUrl, orgSlug, userId, meetingId) on eviction and redaction', async () => {
    const qc = new QueryClient();
    const kDraftM1 = ['meetings', 'followup-draft', SERVER, ORG_A, USER_1, MEETING_1, 'published', 'orig', 'mono'] as const;
    const kNoteM1 = ['meetings', 'followup-note-status', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const kRepliesM1 = ['meetings', 'followup-replies', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const kReplyStatusM1 = ['meetings', 'followup-reply-status', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const kRepliesM2 = ['meetings', 'followup-replies', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const kRepliesOrgB = ['meetings', 'followup-replies', SERVER, ORG_B, USER_1, MEETING_1] as const;

    qc.setQueryData(kDraftM1, makeDraft());
    qc.setQueryData(kNoteM1, { status: { meetingId: MEETING_1, enabled: true, reason: null }, estimate: null });
    qc.setQueryData(kRepliesM1, { meetingId: MEETING_1, inboxAccess: true, unverified: 0, recipients: [] });
    qc.setQueryData(kReplyStatusM1, { status: { meetingId: MEETING_1, enabled: true, reason: null }, estimate: null });
    qc.setQueryData(kRepliesM2, { meetingId: MEETING_2, inboxAccess: true, unverified: 0, recipients: [] });
    qc.setQueryData(kRepliesOrgB, { meetingId: MEETING_1, inboxAccess: true, unverified: 0, recipients: [] });

    evictNotFoundMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    expect(qc.getQueryData(kDraftM1)).toBeUndefined();
    expect(qc.getQueryData(kNoteM1)).toBeUndefined();
    expect(qc.getQueryData(kRepliesM1)).toBeUndefined();
    expect(qc.getQueryData(kReplyStatusM1)).toBeUndefined();
    expect(qc.getQueryData(kRepliesM2)).toBeDefined();
    expect(qc.getQueryData(kRepliesOrgB)).toBeDefined();

    // Redaction clears followup caches for that meeting without touching other orgs.
    qc.setQueryData(kDraftM1, makeDraft());
    qc.setQueryData(kRepliesM1, { meetingId: MEETING_1, inboxAccess: true, unverified: 0, recipients: [] });
    await invalidateMeetingQueriesAfterRedaction(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
    });
    expect(qc.getQueryData(kDraftM1)).toBeUndefined();
    expect(qc.getQueryData(kRepliesM1)).toBeUndefined();
    expect(qc.getQueryData(kRepliesOrgB)).toBeDefined();

    // Scope revocation clears ORG_A without touching ORG_B.
    clearRevokedMeetingsQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A });
    expect(qc.getQueryData(kRepliesM2)).toBeUndefined();
    expect(qc.getQueryData(kRepliesOrgB)).toBeDefined();
  });
});

describe('Slice 3t - Component discipline and VI/EN i18n parity', () => {
  it('verifies FollowupEmailModal and FollowupRepliesCard enforce SPDX, lazy loading, session reset, and zero em dashes', () => {
    const modalSource = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/FollowupEmailModal.tsx'),
      'utf8',
    );
    const repliesSource = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/FollowupRepliesCard.tsx'),
      'utf8',
    );

    expect(modalSource.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(repliesSource.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(modalSource).toContain('session.subscribe');
    expect(modalSource).toContain('refetchOnWindowFocus: false');
    expect(modalSource).toContain('enabled: canQueryOnline');
    expect(modalSource).toContain('enabled: canQueryOnline && aiEnabled');
    expect(repliesSource).toContain('session.subscribe');
    expect(repliesSource).toContain('refetchOnWindowFocus: false');
    expect(repliesSource).toContain('enabled: canQueryReplyStatus');
    expect(modalSource).not.toContain('—');
    expect(repliesSource).not.toContain('—');
  });

  it('maintains complete VI/EN i18n key parity, placeholder parity, zero em dashes, and no coworker chat labels', () => {
    const keys = Object.keys(MESSAGES.vi).filter(
      (key) =>
        key.startsWith('meetings.detail.followup.') ||
        key.startsWith('meetings.detail.followupReplies.'),
    );
    expect(keys.length).toBeGreaterThan(80);

    const placeholdersOf = (text: string) =>
      [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();

    for (const key of keys) {
      const viVal = MESSAGES.vi[key as keyof typeof MESSAGES.vi];
      const enVal = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(typeof viVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal).not.toContain('—');
      expect(enVal).not.toContain('—');
      expect(viVal).not.toMatch(/Hỏi (?:Ly|Uy|Dy|My|Ty|Vy)\b/i);
      expect(placeholdersOf(viVal)).toEqual(placeholdersOf(enVal));
    }
  });
});
