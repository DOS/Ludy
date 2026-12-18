// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { LudyClient } from '@ludy/client';
import {
  loadContactLookupDetail,
  requestContactVySummary,
  searchContacts,
  submitContactQuickNote,
} from '../src/screens/contacts/actions.ts';
import type { ContactDeal, ContactRecord } from '../src/screens/contacts/model.ts';

const PARTY_ID = '00000000-0000-4000-8000-000000000101';
const CONV_ID = '00000000-0000-4000-8000-000000000201';
const NOTE_ID = '00000000-0000-4000-8000-000000000301';
const MEETING_ID = '00000000-0000-4000-8000-000000000401';
const NEXT_STEP_ID = '00000000-0000-4000-8000-000000000501';

function fakeContact(): ContactRecord {
  return {
    id: PARTY_ID,
    kind: 'person',
    name: 'Trần Minh Quân',
    taxCode: null,
    address: '123 Lê Lợi, Q1',
    email: 'quan@example.test',
    phone: '0909123456',
    jobTitle: null,
    website: null,
    version: 2,
    createdAt: '2026-11-20T08:00:00.000Z',
    company: { id: '00000000-0000-4000-8000-000000000199', name: 'Công ty TNHH Sao Mai' },
    peopleCount: 0,
    openDeals: 1,
    referrals: { customers: 0, won: 0 },
    actorOrigin: 'ui',
    tainted: false,
  };
}

function fakeOpenDeal(): ContactDeal {
  return {
    id: '00000000-0000-4000-8000-000000000601',
    partyId: PARTY_ID,
    partyName: 'Trần Minh Quân',
    title: 'Đơn hàng thiết bị tháng 12',
    amount: '32500000.50',
    currency: 'VND',
    stageId: '00000000-0000-4000-8000-000000000701',
    stageKind: 'open',
    expectedClose: '2026-12-10',
    ownerUserId: null,
    lostReason: null,
    closedAt: null,
    version: 1,
    canDelete: true,
    followUp: { id: NEXT_STEP_ID, reason: 'no_activity', sinceOn: '2026-11-12' },
    partyDuplicateOf: null,
    referredByPartyId: null,
    referredByPartyName: null,
    referredByOrigin: 'ui',
    referralWonAt: null,
    createdAt: '2026-11-10T08:00:00.000Z',
    updatedAt: '2026-11-25T08:00:00.000Z',
    actorOrigin: 'ui',
    tainted: false,
  };
}

describe('searchContacts action executor', () => {
  it('sends bounded search filters to crm.contacts.list and handles module-disabled and offline states', async () => {
    let seenInput: unknown = null;
    const client = {
      crm: {
        contacts: {
          list: async (input: unknown) => {
            seenInput = input;
            return { items: [fakeContact()], next: null };
          },
        },
      },
    } as unknown as LudyClient;

    expect(await searchContacts({ client, isOffline: true }, { query: '0909' })).toEqual({
      ok: false,
      reason: 'offline',
    });

    const ok = await searchContacts({ client }, { query: '0909 123 456' });
    expect(ok.ok).toBe(true);
    expect(seenInput).toEqual({
      filters: { v: 1, all: [{ field: 'search', op: 'contains', value: '0909 123 456' }] },
      sort: { field: 'name', dir: 'asc' },
      limit: 20,
    });

    const disabledClient = {
      crm: {
        contacts: {
          list: async () => {
            throw Object.assign(new Error('Mô-đun CRM chưa bật'), { code: 'MODULE_DISABLED', status: 404 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(await searchContacts({ client: disabledClient }, { query: '' })).toMatchObject({
      ok: false,
      reason: 'module-disabled',
    });
  });
});

describe('loadContactLookupDetail read aggregator and AI-off isolation', () => {
  it('loads contact, open deals, last conversation, and notes while skipping AI endpoints when aiEnabled=false', async () => {
    let vyStatusCalled = false;
    let meetingsCalled = false;

    const client = {
      crm: {
        contacts: {
          get: async () => fakeContact(),
          conversations: async () => [
            {
              id: CONV_ID,
              kind: 'direct',
              status: 'new',
              channel: { connectionId: 'c1', provider: 'zalo_oa', displayName: 'Zalo OA' },
              lastMessageAt: '2026-11-26T09:00:00.000Z',
            },
          ],
        },
        deals: {
          list: async () => ({ items: [fakeOpenDeal()], next: null }),
        },
        pipeline: {
          stages: async () => [{ id: '00000000-0000-4000-8000-000000000701', name: 'Báo giá', kind: 'open', position: 2, winProbability: 0 }],
        },
      },
      conversations: {
        get: async () => {
          throw Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', status: 403 });
        },
      },
      notes: {
        panel: async () => ({ pinned: [], latest: [], todos: [] }),
        vyStatus: async () => {
          vyStatusCalled = true;
          return { available: true, reason: null, resetOn: null };
        },
      },
      meetings: {
        links: {
          byTarget: async () => {
            meetingsCalled = true;
            return [];
          },
        },
        brief: {
          status: async () => {
            meetingsCalled = true;
            return { enabled: true, reason: null, estimate: null };
          },
        },
      },
    } as unknown as LudyClient;

    const res = await loadContactLookupDetail({ client }, { partyId: PARTY_ID, role: 'member', aiEnabled: false });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.contact.name).toBe('Trần Minh Quân');
    expect(res.value.openDeals[0]?.amount).toBe('32500000.50');
    expect(res.value.latestConversationRestricted).toBe(true);
    expect(res.value.notesModuleAvailable).toBe(true);
    expect(res.value.partialFailureCount).toBe(0);
    // Strict AI-off guarantee: no AI status RPCs are invoked when deployment AI is off.
    expect(vyStatusCalled).toBe(false);
    expect(meetingsCalled).toBe(false);
  });
});

describe('requestContactVySummary draft-only AI guardrails', () => {
  it('blocks Vy summary cleanly when AI is off, offline, or viewer without calling the server', async () => {
    let called = false;
    const client = {
      notes: {
        summarize: async () => {
          called = true;
          return { state: 'ready', summary: 'x', bullets: [], runId: 'r1', noteId: NOTE_ID, noteRevision: 1, stale: false, dropped: 0, errorCode: null };
        },
      },
    } as unknown as LudyClient;

    const source = { kind: 'note-summary' as const, noteId: NOTE_ID, label: 'Ghi chú gọi điện' };
    expect(await requestContactVySummary({ client }, { source, role: 'owner', aiEnabled: false, locale: 'vi' })).toEqual({
      ok: false,
      reason: 'ai-off',
    });
    expect(await requestContactVySummary({ client, isOffline: true }, { source, role: 'owner', aiEnabled: true, locale: 'vi' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await requestContactVySummary({ client }, { source, role: 'viewer', aiEnabled: true, locale: 'vi' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(called).toBe(false);
  });

  it('calls real server summary endpoints and returns tainted draft-only content', async () => {
    const client = {
      meetings: {
        brief: {
          write: async () => ({
            state: 'written',
            errorCode: null,
            sentences: [
              { text: 'Khách đang chờ báo giá bản cuối.', facts: [1] },
              { text: 'Cần xác nhận lịch giao hàng tháng 12.', facts: [2] },
            ],
            dropped: 0,
          }),
        },
      },
      notes: {
        summarize: async () => ({
          state: 'ready',
          runId: 'r1',
          noteId: NOTE_ID,
          noteRevision: 1,
          stale: false,
          summary: 'Khách quan tâm gói thiết bị 32,5 triệu.',
          bullets: ['Hẹn gọi lại thứ Sáu'],
          dropped: 0,
          errorCode: null,
        }),
      },
    } as unknown as LudyClient;

    const meetingRes = await requestContactVySummary(
      { client },
      { source: { kind: 'meeting-brief', meetingId: MEETING_ID, label: 'Họp báo giá' }, role: 'owner', aiEnabled: true, locale: 'vi' },
    );
    expect(meetingRes).toEqual({
      ok: true,
      value: {
        sourceKind: 'meeting-brief',
        sourceLabel: 'Họp báo giá',
        summary: 'Khách đang chờ báo giá bản cuối.',
        bullets: ['Cần xác nhận lịch giao hàng tháng 12.'],
        tainted: true,
      },
    });

    const noteRes = await requestContactVySummary(
      { client },
      { source: { kind: 'note-summary', noteId: NOTE_ID, label: 'Ghi chú gọi điện' }, role: 'member', aiEnabled: true, locale: 'vi' },
    );
    expect(noteRes).toEqual({
      ok: true,
      value: {
        sourceKind: 'note-summary',
        sourceLabel: 'Ghi chú gọi điện',
        summary: 'Khách quan tâm gói thiết bị 32,5 triệu.',
        bullets: ['Hẹn gọi lại thứ Sáu'],
        tainted: true,
      },
    });

    // Maps BRIEF_OFF, AI_STOPPED, BRIEF_BUSY, and VY_NOT_ALLOWED distinctly without misclassifying as not-found.
    const forbiddenClient = {
      notes: {
        summarize: async () => {
          throw Object.assign(new Error('Vy not allowed'), { code: 'VY_NOT_ALLOWED', status: 403 });
        },
      },
      meetings: {
        brief: {
          write: async () => ({
            state: 'failed',
            errorCode: 'BRIEF_BUSY',
            sentences: [],
            dropped: 0,
          }),
        },
      },
    } as unknown as LudyClient;
    expect(
      await requestContactVySummary(
        { client: forbiddenClient },
        { source: { kind: 'note-summary', noteId: NOTE_ID, label: 'Ghi chú' }, role: 'member', aiEnabled: true, locale: 'vi' },
      ),
    ).toMatchObject({ ok: false, reason: 'ai-forbidden' });
    expect(
      await requestContactVySummary(
        { client: forbiddenClient },
        { source: { kind: 'meeting-brief', meetingId: MEETING_ID, label: 'Họp' }, role: 'member', aiEnabled: true, locale: 'vi' },
      ),
    ).toMatchObject({ ok: false, reason: 'rate-limited', code: 'BRIEF_BUSY' });

    const pausedNoteClient = {
      notes: {
        summarize: async () => ({
          state: 'failed',
          runId: 'r2',
          noteId: NOTE_ID,
          noteRevision: 1,
          stale: false,
          summary: '',
          bullets: [],
          dropped: 0,
          errorCode: 'AI_BUDGET_EXHAUSTED',
        }),
      },
    } as unknown as LudyClient;
    expect(
      await requestContactVySummary(
        { client: pausedNoteClient },
        { source: { kind: 'note-summary', noteId: NOTE_ID, label: 'Ghi chú' }, role: 'member', aiEnabled: true, locale: 'vi' },
      ),
    ).toMatchObject({ ok: false, reason: 'ai-budget', code: 'AI_BUDGET_EXHAUSTED' });
  });
});

describe('submitContactQuickNote write paths and error handling', () => {
  it('submits linked contact notes via notes.create and supports conversation.note fallback', async () => {
    let createdNoteInput: unknown = null;
    let createdConvNoteInput: unknown = null;

    const client = {
      notes: {
        create: async (input: unknown) => {
          createdNoteInput = input;
          return { noteId: NOTE_ID, revision: 1 };
        },
      },
      conversations: {
        note: async (input: unknown) => {
          createdConvNoteInput = input;
          return { noteId: '00000000-0000-4000-8000-000000000999' };
        },
      },
    } as unknown as LudyClient;

    const noteOk = await submitContactQuickNote(
      { client },
      {
        partyId: PARTY_ID,
        contactName: 'Trần Minh Quân',
        title: '',
        body: 'Đã gọi xác nhận lịch giao hàng\nKhách hẹn thứ Hai nhận máy.',
        visibility: 'org',
        role: 'member',
        locale: 'vi',
        targetMode: 'notes',
      },
    );
    expect(noteOk).toEqual({
      ok: true,
      value: { targetMode: 'notes', noteId: NOTE_ID, revision: 1 },
    });
    expect(createdNoteInput).toEqual({
      title: 'Đã gọi xác nhận lịch giao hàng',
      body: 'Đã gọi xác nhận lịch giao hàng\nKhách hẹn thứ Hai nhận máy.',
      visibility: 'org',
      link: { targetType: 'kernel.party', targetId: PARTY_ID },
    });

    const convOk = await submitContactQuickNote(
      { client },
      {
        partyId: PARTY_ID,
        contactName: 'Trần Minh Quân',
        body: 'Ghi chú nội bộ sau cuộc gọi',
        visibility: 'org',
        role: 'owner',
        locale: 'vi',
        targetMode: 'conversation',
        conversationId: CONV_ID,
      },
    );
    expect(convOk).toEqual({
      ok: true,
      value: { targetMode: 'conversation', noteId: '00000000-0000-4000-8000-000000000999' },
    });
    expect(createdConvNoteInput).toEqual({
      conversationId: CONV_ID,
      body: 'Ghi chú nội bộ sau cuộc gọi',
    });
  });

  it('enforces offline, viewer, empty validation, and kernel error mapping without losing input', async () => {
    let reportedAuthError = false;
    const failingClient = {
      notes: {
        create: async () => {
          throw Object.assign(new Error('Unauthorized'), { code: 'UNAUTHORIZED', status: 401 });
        },
      },
    } as unknown as LudyClient;

    expect(
      await submitContactQuickNote(
        { client: failingClient, isOffline: true },
        { partyId: PARTY_ID, contactName: 'Quân', body: 'test', visibility: 'org', role: 'member', locale: 'vi', targetMode: 'notes' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(
      await submitContactQuickNote(
        { client: failingClient },
        { partyId: PARTY_ID, contactName: 'Quân', body: 'test', visibility: 'org', role: 'viewer', locale: 'vi', targetMode: 'notes' },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });

    expect(
      await submitContactQuickNote(
        { client: failingClient },
        { partyId: PARTY_ID, contactName: 'Quân', body: '   ', visibility: 'org', role: 'member', locale: 'vi', targetMode: 'notes' },
      ),
    ).toEqual({ ok: false, reason: 'empty' });

    const authRes = await submitContactQuickNote(
      {
        client: failingClient,
        onKernelError: () => {
          reportedAuthError = true;
        },
      },
      { partyId: PARTY_ID, contactName: 'Quân', body: 'Ghi chú test', visibility: 'private', role: 'member', locale: 'vi', targetMode: 'notes' },
    );
    expect(authRes).toEqual({ ok: false, reason: 'auth' });
    expect(reportedAuthError).toBe(true);
  });
});
