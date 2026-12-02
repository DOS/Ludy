// SPDX-License-Identifier: AGPL-3.0-only
// The recording notice kit (Meetings A1, #3159; plan docs/plan/meetings-integrations.md section 4.1). One fixed, versioned
// text the recorder copies and pastes in the call's chat, so everyone is told before audio starts. This file is the only
// place the words live: the app and the extension both import it, and the version of the text that was copied is what the
// meeting row stores as `consent_notice_version`. Ludy never posts anything into a call, and nothing here calls a model:
// a notice is a legal act, not a draft.
//
// DRAFT, PENDING THE LAWYER'S READING (#2585). The wording is commentary until a lawyer confirms it against Law 91/2025
// and Decree 356/2025. It is not legal advice and the screens say so. Changing a word means a new version string.

export const RECORDING_NOTICE_LANGUAGES = ['vi', 'en'] as const;
export type RecordingNoticeLanguage = (typeof RECORDING_NOTICE_LANGUAGES)[number];

export interface RecordingNotice {
  // Stored on the meeting. Same string as the server's CONSENT_NOTICE_VERSION (a test ties the two).
  version: string;
  // Pending the lawyer's reading (#2585); the screens show it as a draft.
  reviewed: false;
  reviewIssue: 2585;
  text: Record<RecordingNoticeLanguage, string>;
}

export const RECORDING_NOTICE: RecordingNotice = {
  version: '2026-11-v1',
  reviewed: false,
  reviewIssue: 2585,
  text: {
    vi: 'Cuộc họp này đang được ghi âm để lập biên bản. Nếu ai không đồng ý, xin báo ngay để chúng tôi dừng ghi.',
    en: 'This meeting is being recorded to prepare the minutes. If anyone does not agree, please say so now and we will stop recording.',
  },
};

// The notice of an IMPORT (Meetings C1, #3173): the recording was made by the meeting platform, which showed its own notice to everyone in the call. The importer confirms that, and this text says
// what Ludy does with the copy. Ludy posts nothing into a call and never deletes the platform's copy. Stored as `consent_notice_version` with the consent method `platform_notice`.
// DRAFT, PENDING THE LAWYER'S READING (#2585), like the live notice above. Changing a word means a new version string.
export const IMPORT_NOTICE: RecordingNotice = {
  // Same string as the server's IMPORT_CONSENT_NOTICE_VERSION (a test ties the two).
  version: '2026-11-imp-v1',
  reviewed: false,
  reviewIssue: 2585,
  text: {
    vi: 'Nền tảng họp đã hiện thông báo ghi hình của chính nó cho mọi người trong cuộc họp. Ludy chỉ nhập bản ghi để lập biên bản, và tự phiên âm âm thanh. Bản gốc vẫn nằm ở nền tảng họp: Ludy không bao giờ xóa nó.',
    en: "The meeting platform showed its own recording notice to everyone in the call. Ludy imports the recording only to prepare the minutes and transcribes the audio on its own. The platform's copy stays where it is: Ludy never deletes it.",
  },
};

// The notice of an import under a written consent method (`in_invite`, `in_writing`, #3289, #5824): the importer confirms that every participant was told in writing, so this text does not say that the platform
// showed a notice; it says what Ludy does with the copy. Stored as `consent_notice_version` with that method. DRAFT, PENDING THE LAWYER'S READING (#2585). Changing a word means a new version string.
export const IMPORT_WRITTEN_NOTICE: RecordingNotice = {
  // Same string as the server's IMPORT_WRITTEN_CONSENT_NOTICE_VERSION (a test ties the two).
  version: '2026-12-impw-v1',
  reviewed: false,
  reviewIssue: 2585,
  text: {
    vi: 'Mọi người trong cuộc họp đã được báo bằng văn bản về việc ghi hình. Ludy chỉ nhập bản ghi để lập biên bản, và tự phiên âm âm thanh. Bản gốc vẫn nằm ở nền tảng họp: Ludy không bao giờ xóa nó.',
    en: "Everyone in the call was told about the recording in writing. Ludy imports the recording only to prepare the minutes and transcribes the audio on its own. The platform's copy stays where it is: Ludy never deletes it.",
  },
};

// The notice an import of this method shows and records.
export function importNoticeFor(method: string): RecordingNotice {
  return method === 'platform_notice' ? IMPORT_NOTICE : IMPORT_WRITTEN_NOTICE;
}

// The meeting's language is the default; anything else (automatic, unknown) falls back to Vietnamese.
export function noticeLanguageFor(meetingLanguage: string): RecordingNoticeLanguage {
  return meetingLanguage === 'en' ? 'en' : 'vi';
}

export function otherNoticeLanguage(language: RecordingNoticeLanguage): RecordingNoticeLanguage {
  return language === 'vi' ? 'en' : 'vi';
}

// What goes on the clipboard, and the version that goes with it: the caller sends that version when it creates the meeting.
export function noticeToCopy(language: RecordingNoticeLanguage): { text: string; version: string } {
  return { text: RECORDING_NOTICE.text[language], version: RECORDING_NOTICE.version };
}
