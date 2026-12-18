// SPDX-License-Identifier: AGPL-3.0-only
// Constants and helpers for Meetings Slice 3z (Org Settings & Templates Governance).

export const MEETING_AUDIO_RETENTION_CHOICES = [0, 7, 30, 90] as const;
export const MEETING_VIDEO_RETENTION_CHOICES = [7, 30] as const;
export const MEETING_TEXT_RETENTION_CHOICES = [0, 90, 365, 730] as const;

export type MeetingConsentPolicyValue = 'standard' | 'strict';

export const TEMPLATE_NAME_MAX = 80;
export const SECTION_TITLE_MAX = 60;
export const SECTION_HINT_MAX = 200;
export const TEMPLATES_ACTIVE_MAX = 50;
export const SECTIONS_MAX = 8;
export const SECTIONS_MIN = 1;

// Invisible character strip pattern (matches kernel-contract)
const INVISIBLE_PATTERN =
  '(?:[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u115f\\u1160\\u180b-\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\u2800\\u3164\\uffa0\\ufeff\\ufff9-\\ufffb\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e007f}]|\\u034f)';
const STRIP = new RegExp(INVISIBLE_PATTERN, 'gu');
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

export function cleanTemplateText(raw: string): string {
  return raw.replace(LONE_SURROGATE, ' ').replace(STRIP, ' ').replace(/\s+/gu, ' ').trim();
}

export function meetingSettingsProblem(s: { audioRetentionDays: number; videoRetentionDays: number }): string | null {
  return s.videoRetentionDays > Math.max(s.audioRetentionDays, 7) ? 'video_longer_than_audio' : null;
}

export interface TemplateSectionInput {
  key?: string;
  title: string;
  hint: string;
}

export interface TemplateInput {
  name: string;
  sections: TemplateSectionInput[];
}

export interface MeetingSettings {
  audioRetentionDays: number;
  videoRetentionDays: number;
  textRetentionDays: number;
}
export interface MeetingConsentPolicyState {
  policy: MeetingConsentPolicyValue;
}
export interface MeetingMinutesEsignState {
  enabled: boolean;
}

export function removeDiacritics(s: string): string { return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase(); }

export interface MinutesTemplateView {
  id: string;
  name: string;
  sections: Array<{ key: string; title: string; hint: string }>;
  archived: boolean;
}
