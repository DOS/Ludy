// SPDX-License-Identifier: AGPL-3.0-only
// The events scope is named in two places that cannot import each other: the contract (the kernel checks a grant for it)
// and the Google adapter (the connect dialog asks for it). They must be the same string.
import { describe, expect, it } from 'vitest';
import { GOOGLE_CALENDAR_EVENTS_READ_SCOPE as ASKED_READ, GOOGLE_CALENDAR_EVENTS_SCOPE as ASKED, MICROSOFT_CALENDAR_READ_SCOPE as ASKED_MICROSOFT, MICROSOFT_CALENDAR_WRITE_SCOPE as ASKED_MICROSOFT_WRITE, CALDAV_WRITE_SCOPE as ASKED_CALDAV_WRITE } from '@ludy/channel';
import { GOOGLE_CALENDAR_EVENTS_READ_SCOPE as CHECKED_READ, GOOGLE_CALENDAR_EVENTS_SCOPE as CHECKED, MICROSOFT_CALENDAR_READ_SCOPE as CHECKED_MICROSOFT, MICROSOFT_CALENDAR_WRITE_SCOPE as CHECKED_MICROSOFT_WRITE, CALDAV_WRITE_SCOPE as CHECKED_CALDAV_WRITE, calendarReadScope, calendarWriteScope, canReadEventsWith, canWriteBackWith } from '@ludy/kernel-contract';

describe('the Google events scope', () => {
  it('is the same string where the adapter asks for it and where the kernel checks for it', () => {
    expect(ASKED).toBe(CHECKED);
    expect(CHECKED).toBe('https://www.googleapis.com/auth/calendar.events.owned');
  });
});

describe('the Google events-read scope (B1, #3165)', () => {
  it('is the same string where the adapter asks for it and where the kernel checks for it, and the narrowest read of owned calendars', () => {
    expect(ASKED_READ).toBe(CHECKED_READ);
    expect(CHECKED_READ).toBe('https://www.googleapis.com/auth/calendar.events.owned.readonly');
    // Not the write scope, so a grant for write-back never reads titles and a grant for reading never writes.
    expect(CHECKED_READ).not.toBe(CHECKED);
  });
});

describe('the Microsoft calendar read scope (B3, #3167)', () => {
  it('is the same string where the adapter asks for it and where the kernel checks for it', () => {
    expect(ASKED_MICROSOFT).toBe(CHECKED_MICROSOFT);
  });

  it('is the read scope of a Microsoft connection and no one else\'s, and Google keeps its own', () => {
    expect(calendarReadScope('microsoft')).toBe(CHECKED_MICROSOFT);
    expect(calendarReadScope('google')).toBe(CHECKED_READ);
    expect(calendarReadScope('caldav')).toBeNull();
    expect(canReadEventsWith('microsoft', ['openid', CHECKED_MICROSOFT])).toBe(true);
    // A grant of the other provider's scope opens nothing.
    expect(canReadEventsWith('microsoft', [CHECKED_READ])).toBe(false);
    expect(canReadEventsWith('google', [CHECKED_MICROSOFT])).toBe(false);
    expect(canReadEventsWith('caldav', [CHECKED_MICROSOFT, CHECKED_READ])).toBe(false);
  });
});

describe('the Microsoft calendar write scope (C6c, #2125)', () => {
  it('is the same string where the adapter asks for it and where the kernel checks for it, and not the read scope', () => {
    expect(ASKED_MICROSOFT_WRITE).toBe(CHECKED_MICROSOFT_WRITE);
    expect(CHECKED_MICROSOFT_WRITE).toBe('Calendars.ReadWrite');
    expect(CHECKED_MICROSOFT_WRITE).not.toBe(CHECKED_MICROSOFT);
  });

  it('is the write scope of a Microsoft connection and no one else\'s, and Google keeps its own', () => {
    expect(calendarWriteScope('microsoft')).toBe(CHECKED_MICROSOFT_WRITE);
    expect(calendarWriteScope('google')).toBe(CHECKED);
    // CalDAV has no provider grant, only its own label (below).
    expect(calendarWriteScope('caldav')).toBe(CHECKED_CALDAV_WRITE);
    expect(canWriteBackWith('microsoft', ['openid', CHECKED_MICROSOFT_WRITE])).toBe(true);
    // The read does not write, and a grant of the other provider's scope opens nothing.
    expect(canWriteBackWith('microsoft', [CHECKED_MICROSOFT])).toBe(false);
    expect(canWriteBackWith('microsoft', [CHECKED])).toBe(false);
    expect(canWriteBackWith('google', [CHECKED_MICROSOFT_WRITE])).toBe(false);
    expect(canWriteBackWith('caldav', [CHECKED, CHECKED_MICROSOFT_WRITE])).toBe(false);
  });
});

describe('the CalDAV write label (C6d, #2126)', () => {
  it('is the same string where the adapter sets it and where the kernel checks for it', () => {
    expect(ASKED_CALDAV_WRITE).toBe(CHECKED_CALDAV_WRITE);
    expect(CHECKED_CALDAV_WRITE).toBe('caldav.write');
  });

  it('is the write label of a CalDAV connection and no one else\'s, and CalDAV reads no meetings', () => {
    expect(calendarWriteScope('caldav')).toBe(CHECKED_CALDAV_WRITE);
    expect(canWriteBackWith('caldav', ['caldav', CHECKED_CALDAV_WRITE])).toBe(true);
    // The plain label does not write, and no other provider's grant opens it.
    expect(canWriteBackWith('caldav', ['caldav'])).toBe(false);
    expect(canWriteBackWith('caldav', [CHECKED, CHECKED_MICROSOFT_WRITE])).toBe(false);
    expect(canWriteBackWith('google', [CHECKED_CALDAV_WRITE])).toBe(false);
    expect(canWriteBackWith('microsoft', [CHECKED_CALDAV_WRITE])).toBe(false);
    expect(calendarReadScope('caldav')).toBeNull();
    expect(canReadEventsWith('caldav', ['caldav', CHECKED_CALDAV_WRITE])).toBe(false);
  });
});
