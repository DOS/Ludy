// SPDX-License-Identifier: AGPL-3.0-only
// The popup's two languages (#3008): English has every key Vietnamese has (and no other), no text is empty, the consent step keeps its three confirmations in both, and the
// language is chosen from the browser's: English for English, Vietnamese for anything else.
import { describe, expect, it } from 'vitest';
import { ENGLISH, VIETNAMESE, chooseStrings } from '../src/strings.ts';

const paths = (value: unknown, prefix = ''): string[] =>
  typeof value === 'string' ? [prefix] : Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) => paths(inner, prefix === '' ? key : `${prefix}.${key}`));
const texts = (value: unknown): string[] => (typeof value === 'string' ? [value] : Object.values(value as Record<string, unknown>).flatMap(texts));

describe('popup strings', () => {
  it('English has exactly the keys Vietnamese has', () => {
    expect(paths(ENGLISH).sort()).toEqual(paths(VIETNAMESE).sort());
  });

  it('no text is empty, and English is not Vietnamese left untranslated (apart from the brand)', () => {
    expect(texts(ENGLISH).every((t) => t.trim() !== '')).toBe(true);
    expect(texts(VIETNAMESE).every((t) => t.trim() !== '')).toBe(true);
    const same = paths(ENGLISH).filter((path) => {
      const get = (s: unknown) => path.split('.').reduce((v, k) => (v as Record<string, unknown>)[k], s) as string;
      return get(ENGLISH) === get(VIETNAMESE);
    });
    expect(same.sort()).toEqual(['title']);
  });

  it('removes legacy own-server and popup device-note strings (#5224)', () => {
    for (const removed of ['setupTitle', 'cloud', 'selfHosted', 'addressPlaceholder', 'save', 'changeAddress', 'signInDeviceNote', 'signOutNote']) {
      expect(Object.hasOwn(ENGLISH, removed)).toBe(false);
      expect(Object.hasOwn(VIETNAMESE, removed)).toBe(false);
    }
    expect(ENGLISH.signInSubtitle).toContain('Ludy Cloud');
    expect(VIETNAMESE.signInSubtitle).toContain('Ludy Cloud');
    expect(ENGLISH.connectedCountdown).toContain('{seconds}');
    expect(VIETNAMESE.connectedCountdown).toContain('{seconds}');
  });

  it('has clear reopen hint wording for first-use activeTab in both languages (#3742, #9537)', () => {
    expect(ENGLISH.clipReopenRequired).toMatch(/toolbar/i);
    expect(ENGLISH.clipReopenRequired).toMatch(/reopen/i);
    expect(VIETNAMESE.clipReopenRequired).toMatch(/thanh công cụ/);
    expect(VIETNAMESE.clipReopenRequired).toMatch(/mở lại/);
    expect(ENGLISH.meetingsReopenRequired).toMatch(/reopen/i);
    expect(VIETNAMESE.meetingsReopenRequired).toMatch(/mở lại/);
    expect(ENGLISH.starting).toBe('Starting...');
    expect(VIETNAMESE.starting).toBe('Đang bắt đầu...');
    for (const strings of [ENGLISH, VIETNAMESE]) {
      expect(strings.starting).not.toContain('\u2014');
      expect(strings.meetingsReopenRequired).not.toContain('\u2014');
      expect(strings.videoMissing).not.toContain('\u2014');
      expect(strings.videoMissing.length).toBeGreaterThan(0);
    }
  });

  it('the consent step has its method choices and the confirmation in both languages', () => {
    for (const strings of [ENGLISH, VIETNAMESE]) {
      expect(Object.keys(strings.consentMethods).sort()).toEqual(['in_call_chat', 'in_invite', 'in_writing', 'told_at_start']);
      expect(strings.consentConfirm.length).toBeGreaterThan(20);
      expect(strings.blockers.consentAgreed.length).toBeGreaterThan(0);
    }
  });

  it('includes live quick-tag, countdown, and recent filter strings with required placeholders and zero em dashes (#9708)', () => {
    for (const strings of [ENGLISH, VIETNAMESE]) {
      expect(strings.recNoteTimestampTitle).toContain('{time}');
      expect(strings.recNoteTimestampFrozenTitle).toContain('{time}');
      expect(strings.recNotesCount).toContain('{count}');
      expect(strings.agendaCountdown.inMinutes).toContain('{minutes}');
      expect(strings.agendaCountdown.inHours).toContain('{hours}');
      expect(strings.agendaCountdown.inHoursMinutes).toContain('{hours}');
      expect(strings.agendaCountdown.inHoursMinutes).toContain('{minutes}');
      expect(Object.keys(strings.recentFilters).sort()).toEqual(['all', 'error', 'processing', 'ready']);
      expect(Object.keys(strings.recentFilterEmpty).sort()).toEqual(['all', 'error', 'processing', 'ready']);
      for (const value of texts(strings)) {
        expect(value).not.toContain('\u2014');
      }
    }
  });

  it('includes pre-meeting prep copy, overdue, agenda refresh, and recent link share strings with placeholders (#9716)', () => {
    const countKeys = [
      'agendaPrepCountActionOne',
      'agendaPrepCountActionMany',
      'agendaPrepCountDecisionOne',
      'agendaPrepCountDecisionMany',
    ] as const;
    const plainKeys = [
      'agendaRefresh',
      'agendaRefreshing',
      'agendaPrepOverdue',
      'agendaPrepCopy',
      'agendaPrepCopied',
      'agendaPrepCopyFailed',
      'recentCopyLink',
      'recentLinkCopied',
      'recentLinkCopyFailed',
    ] as const;
    for (const key of [...countKeys, ...plainKeys]) {
      expect(ENGLISH[key]).not.toBe(VIETNAMESE[key]);
    }
    for (const strings of [ENGLISH, VIETNAMESE]) {
      for (const key of countKeys) {
        expect(strings[key]).toContain('{count}');
        expect(strings[key].length).toBeLessThanOrEqual(75);
      }
      for (const key of plainKeys) {
        expect(strings[key].trim().length).toBeGreaterThan(0);
        expect(strings[key].length).toBeLessThanOrEqual(75);
      }
    }
  });

  it('includes 1-click re-detect, pre-recording readiness, and capture-mode pill strings with zero em dashes (#9840)', () => {
    const titleKeys = ['liveRedetectUpdated', 'liveRedetectKeptManual'] as const;
    const plainKeys = [
      'liveRedetect',
      'liveRedetecting',
      'liveRedetectLabel',
      'liveRedetectNotFound',
      'readinessLabel',
      'readinessMicReady',
      'readinessMicPrompt',
      'readinessMicAllow',
      'readinessMicBlocked',
      'readinessTabRestricted',
      'recModeGroupLabel',
      'recModeTabAndMic',
      'recModeTabOnly',
      'recModeWithVideo',
      'recModeAudioOnly',
    ] as const;
    for (const key of [...titleKeys, ...plainKeys]) {
      expect(ENGLISH[key]).not.toBe(VIETNAMESE[key]);
    }
    for (const strings of [ENGLISH, VIETNAMESE]) {
      for (const key of titleKeys) {
        expect(strings[key]).toContain('{title}');
        expect(strings[key]).not.toContain('\u2014');
      }
      for (const key of plainKeys) {
        expect(strings[key].trim().length).toBeGreaterThan(0);
        expect(strings[key]).not.toContain('\u2014');
      }
    }
  });

  it.each([
    ['en', ENGLISH],
    ['en-US', ENGLISH],
    ['en-GB', ENGLISH],
    ['EN_us', ENGLISH],
    ['vi', VIETNAMESE],
    ['vi-VN', VIETNAMESE],
    ['fr', VIETNAMESE],
    ['de-DE', VIETNAMESE],
    ['enx', VIETNAMESE],
    ['', VIETNAMESE],
    [undefined, VIETNAMESE],
    [null, VIETNAMESE],
  ])('the browser language %s gives the right words', (language, expected) => {
    expect(chooseStrings(language)).toBe(expected);
  });
});

describe('pending recovery words (#9856)', () => {
  it.each([
    ['vi', VIETNAMESE],
    ['en', ENGLISH],
  ])('%s keeps the progress placeholders and a label for every new action', (_name, words) => {
    expect(words.retryAllProgress).toContain('{n}');
    expect(words.retryAllProgress).toContain('{total}');
    expect(words.retryAllSummary).toContain('{n}');
    expect(words.retryAllSummary).toContain('{total}');
    expect(words.retryFailedReason).toContain('{reason}');
    for (const label of [words.retrying, words.retryAll, words.backup, words.openOnLudy, words.pendingAudio, words.pendingVideo]) {
      expect(label.length).toBeGreaterThan(0);
      expect(label).not.toContain('\u2014');
    }
  });
});

