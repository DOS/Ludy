// SPDX-License-Identifier: AGPL-3.0-only
// The recording notice the popup shows is the version the server stores (Meetings A1, #3159): one text file, one version,
// and the server refuses a version it does not know.
import { describe, expect, it } from 'vitest';
import { CONSENT_NOTICE_VERSION, IMPORT_CONSENT_NOTICE_VERSION, IMPORT_WRITTEN_CONSENT_NOTICE_VERSION, KNOWN_CONSENT_NOTICE_VERSIONS, RECORDING_STOP_REASONS as CONTRACT_REASONS, zMeetingCreate } from '@ludy/kernel-contract';
import { IMPORT_NOTICE, IMPORT_WRITTEN_NOTICE, RECORDING_NOTICE, RECORDING_STOP_REASONS, importNoticeFor, noticeToCopy } from '@ludy/meeting-recorder';
import { consentBlocker } from '../src/consent.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';

const base = { title: 'Họp', consentMethod: 'in_call_chat' } as const;

describe('recording notice in the popup', () => {
  it('the text copied carries the version the server stores', () => {
    expect(RECORDING_NOTICE.version).toBe(CONSENT_NOTICE_VERSION);
    expect(KNOWN_CONSENT_NOTICE_VERSIONS).toContain(noticeToCopy('vi').version);
    expect(noticeToCopy('en').version).toBe(CONSENT_NOTICE_VERSION);
  });

  it('the import notice of the recorder kit is the version the server knows (C1, #3173)', () => {
    expect(IMPORT_NOTICE.version).toBe(IMPORT_CONSENT_NOTICE_VERSION);
    expect(KNOWN_CONSENT_NOTICE_VERSIONS).toContain(IMPORT_NOTICE.version);
    expect(IMPORT_NOTICE.version.length).toBeLessThanOrEqual(20);
  });

  it('the written import notice is the written version the server knows, and has its own text (#5824)', () => {
    expect(IMPORT_WRITTEN_NOTICE.version).toBe(IMPORT_WRITTEN_CONSENT_NOTICE_VERSION);
    expect(KNOWN_CONSENT_NOTICE_VERSIONS).toContain(IMPORT_WRITTEN_NOTICE.version);
    expect(IMPORT_WRITTEN_NOTICE.version.length).toBeLessThanOrEqual(20);
    expect(IMPORT_WRITTEN_NOTICE.version).not.toBe(IMPORT_NOTICE.version);
    for (const language of ['vi', 'en'] as const) expect(IMPORT_WRITTEN_NOTICE.text[language]).not.toBe(IMPORT_NOTICE.text[language]);
    expect(importNoticeFor('platform_notice')).toBe(IMPORT_NOTICE);
    expect(importNoticeFor('in_invite')).toBe(IMPORT_WRITTEN_NOTICE);
    expect(importNoticeFor('in_writing')).toBe(IMPORT_WRITTEN_NOTICE);
  });

  it('the server accepts the shipped version and the new method, and refuses an unknown version', () => {
    expect(zMeetingCreate.safeParse({ ...base, consentNoticeVersion: RECORDING_NOTICE.version }).success).toBe(true);
    expect(zMeetingCreate.safeParse(base).success).toBe(true);
    expect(zMeetingCreate.safeParse({ ...base, consentNoticeVersion: '1999-01-v9' }).success).toBe(false);
  });

  it('pasting the notice in the call chat is a method, but the confirmation is still needed', () => {
    expect(consentBlocker({ title: 'Họp', consentMethod: 'in_call_chat', consentAgreed: true })).toBeNull();
    expect(consentBlocker({ title: 'Họp', consentMethod: 'in_call_chat', consentAgreed: false })).toBe('consentAgreed');
  });

  it('the stop reason codes of the recorder are the ones the server accepts, and each has words in both languages', () => {
    expect([...RECORDING_STOP_REASONS]).toEqual([...CONTRACT_REASONS]);
    for (const strings of [ENGLISH, VIETNAMESE]) expect(Object.keys(strings.lostReasons).sort()).toEqual([...CONTRACT_REASONS].sort());
  });

  it('both languages of the popup label the draft status without internal issue numbers and label the copy button', () => {
    for (const strings of [ENGLISH, VIETNAMESE]) {
      expect(strings.noticeDraft).not.toContain('#2585');
      expect(strings.noticeDraft).toMatch(/luật sư|legal review/i);
      expect(strings.noticeCopy.length).toBeGreaterThan(0);
      expect(strings.consentMethods.in_call_chat.length).toBeGreaterThan(0);
    }
  });
});
