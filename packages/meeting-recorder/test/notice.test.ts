// SPDX-License-Identifier: AGPL-3.0-only
// The recording notice kit (Meetings A1, #3159): fixed text, a version, the meeting's language as the default.
import { describe, expect, it } from 'vitest';
import { beginRecording, isRecordingStopReason, noticeLanguageFor, noticeToCopy, otherNoticeLanguage, HR_MINUTES_COPY_NOTICE, IMPORT_NOTICE, IMPORT_WRITTEN_NOTICE, RECORDING_NOTICE, stopReasonForUpload, type ChunkStore, type RecordingMeta } from '../src/index.ts';

describe('recording notice kit', () => {
  it('has a Vietnamese and an English text, a version, and says it awaits the lawyer (#2585)', () => {
    expect(RECORDING_NOTICE.version).toMatch(/^\d{4}-\d{2}-v\d+$/);
    expect(RECORDING_NOTICE.reviewed).toBe(false);
    expect(RECORDING_NOTICE.reviewIssue).toBe(2585);
    expect(RECORDING_NOTICE.text.vi).toContain('ghi âm');
    expect(RECORDING_NOTICE.text.en).toContain('recorded');
  });

  it('defaults to the meeting language, Vietnamese when unknown or automatic', () => {
    expect(noticeLanguageFor('en')).toBe('en');
    expect(noticeLanguageFor('vi')).toBe('vi');
    expect(noticeLanguageFor('auto')).toBe('vi');
    expect(otherNoticeLanguage('vi')).toBe('en');
    expect(otherNoticeLanguage('en')).toBe('vi');
  });

  it('copies the text together with the version that is stored on the meeting', () => {
    expect(noticeToCopy('vi')).toEqual({ text: RECORDING_NOTICE.text.vi, version: RECORDING_NOTICE.version });
    expect(noticeToCopy('en').version).toBe(RECORDING_NOTICE.version);
  });

  it('has an import notice (C1, #3173): its own version, a draft, and the platform notice, the copy that stays and the own transcript in both languages', () => {
    expect(IMPORT_NOTICE.version).not.toBe(RECORDING_NOTICE.version);
    expect(IMPORT_NOTICE.version.length).toBeLessThanOrEqual(20);
    expect(IMPORT_NOTICE.reviewed).toBe(false);
    expect(IMPORT_NOTICE.reviewIssue).toBe(2585);
    expect(IMPORT_NOTICE.text.vi).toContain('nền tảng họp');
    expect(IMPORT_NOTICE.text.vi).toContain('không bao giờ xóa');
    expect(IMPORT_NOTICE.text.vi).toContain('phiên âm');
    expect(IMPORT_NOTICE.text.en).toContain('platform showed its own recording notice');
    expect(IMPORT_NOTICE.text.en).toContain('never deletes');
    expect(IMPORT_NOTICE.text.en).toContain('transcribes the audio on its own');
    // The written import notice does not claim the platform showed a notice (#5824); it says what Ludy does with the copy.
    expect(IMPORT_WRITTEN_NOTICE.text.en).not.toContain('platform showed');
    expect(IMPORT_WRITTEN_NOTICE.text.en).toContain('in writing');
    expect(IMPORT_WRITTEN_NOTICE.text.en).toContain('never deletes');
    expect(IMPORT_WRITTEN_NOTICE.reviewed).toBe(false);
  });

  it('has a separate HR minutes-copy notice (#5914, #5916) awaiting lawyer sign-off with both languages', () => {
    expect(HR_MINUTES_COPY_NOTICE.version).toBe('2026-12-hrm-v1');
    expect(HR_MINUTES_COPY_NOTICE.version.length).toBeLessThanOrEqual(20);
    expect(HR_MINUTES_COPY_NOTICE.reviewed).toBe(false);
    expect(HR_MINUTES_COPY_NOTICE.reviewIssue).toBe(5916);
    expect(HR_MINUTES_COPY_NOTICE.text.vi).toContain('hồ sơ nhân sự');
    expect(HR_MINUTES_COPY_NOTICE.text.vi).toContain('không gồm bản ghi âm, ghi hình hay bản chép lời');
    expect(HR_MINUTES_COPY_NOTICE.text.en).toContain('HR file');
    expect(HR_MINUTES_COPY_NOTICE.text.en).toContain('never the audio, video, or transcript');
  });

  it('has no em dash and no markup in any text', () => {
    for (const text of [...Object.values(RECORDING_NOTICE.text), ...Object.values(IMPORT_NOTICE.text), ...Object.values(IMPORT_WRITTEN_NOTICE.text), ...Object.values(HR_MINUTES_COPY_NOTICE.text)]) {
      expect(text).not.toMatch(/—|–|<|>/);
    }
  });
});

describe('how a recording ended (A1, #3159)', () => {
  const store = (): ChunkStore & { saved: RecordingMeta[] } => {
    const saved: RecordingMeta[] = [];
    return { saved, put: async (m) => void saved.push(m), append: async () => undefined, list: async () => [], chunks: async () => [], remove: async () => undefined };
  };
  const base = { id: 'r1', scope: 'org:user', meetingId: 'm1', title: 'Họp', kind: 'audio' as const, mimeType: 'audio/webm', startedAt: 1 };

  it('sends no reason for a stop the recorder asked for, the code for one that ended by itself, and "unknown" for one nobody saw end', () => {
    expect(stopReasonForUpload({ stopped: 'user' })).toBeUndefined();
    expect(stopReasonForUpload({ stopped: 'tab_closed' })).toBe('tab_closed');
    expect(stopReasonForUpload({})).toBe('unknown');
  });

  it('keeps the first word on how it ended and saves it with the recording', async () => {
    const s = store();
    const writer = await beginRecording(s, base);
    await writer.markStopped('mic_lost');
    await writer.markStopped('user');
    expect(writer.meta().stopped).toBe('mic_lost');
    expect(s.saved.at(-1)?.stopped).toBe('mic_lost');
  });

  it('isolates a throwing onMarkStoppedError callback so markStopped resolves and queue stays usable', async () => {
    const s = store();
    let failStop = true;
    const origPut = s.put;
    s.put = async (meta) => {
      if (failStop && meta.stopped !== undefined) throw new Error('QuotaExceededError');
      return origPut(meta);
    };
    let loggedError: unknown;
    const writer = await beginRecording(s, base, {
      onMarkStoppedError: (error) => {
        loggedError = error;
        throw new Error('console.warn failed');
      },
    });
    await expect(writer.markStopped('user')).resolves.toBeUndefined();
    expect(loggedError).toBeInstanceOf(Error);
    failStop = false;
    await expect(writer.touch(500)).resolves.toBeUndefined();
    expect(s.saved.at(-1)?.elapsedMs).toBe(500);
  });

  it('knows its codes', () => {
    expect(isRecordingStopReason('left_screen')).toBe(true);
    expect(isRecordingStopReason('because')).toBe(false);
    expect(isRecordingStopReason(undefined)).toBe(false);
  });
});
