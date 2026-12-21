// SPDX-License-Identifier: AGPL-3.0-only
// Constants, validators, payload builders, and response sanitizers for Meetings Slice 3z
// (Org Settings & Templates Governance).

import { isValidUuid } from '../conversations/model.ts';
import type { MinutesTemplateView } from './model.ts';

export const MEETING_AUDIO_RETENTION_CHOICES = Object.freeze([0, 7, 30, 90] as const);
export const MEETING_VIDEO_RETENTION_CHOICES = Object.freeze([7, 30] as const);
export const MEETING_TEXT_RETENTION_CHOICES = Object.freeze([0, 90, 365, 730] as const);

export type MeetingConsentPolicyValue = 'standard' | 'strict';

export const TEMPLATE_NAME_MAX = 80;
export const SECTION_TITLE_MAX = 60;
export const SECTION_HINT_MAX = 200;
export const TEMPLATES_ACTIVE_MAX = 50;
export const SECTIONS_MAX = 8;
export const SECTIONS_MIN = 1;

const AUDIO_RETENTION_SET: ReadonlySet<number> = new Set<number>(MEETING_AUDIO_RETENTION_CHOICES);
const VIDEO_RETENTION_SET: ReadonlySet<number> = new Set<number>(MEETING_VIDEO_RETENTION_CHOICES);
const TEXT_RETENTION_SET: ReadonlySet<number> = new Set<number>(MEETING_TEXT_RETENTION_CHOICES);

const SECTION_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;

const LINE_BREAK_SOURCE = '[\\r\\n\\t\\f\\v\\u0085\\u2028\\u2029]+';
const LONE_SURROGATE_SOURCE =
  '[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]';
const VARIATION_SELECTOR_SOURCE = '[\\ufe00-\\ufe0f\\u{e0100}-\\u{e01ef}]';
const INVISIBLE_STRIP_SOURCE =
  '[\\p{Cc}\\p{Cf}\\u034f\\u115f\\u1160\\u180b-\\u180e\\u2800\\u3164\\uffa0\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e007f}]';

const LINE_BREAK_RE = new RegExp(LINE_BREAK_SOURCE, 'gu');
const LONE_SURROGATE_RE = new RegExp(LONE_SURROGATE_SOURCE, 'g');
const VARIATION_SELECTOR_RE = new RegExp(VARIATION_SELECTOR_SOURCE, 'gu');
const INVISIBLE_STRIP_RE = new RegExp(INVISIBLE_STRIP_SOURCE, 'gu');

const HAS_LINE_BREAK_RE = new RegExp(LINE_BREAK_SOURCE, 'u');
const HAS_LONE_SURROGATE_RE = new RegExp(LONE_SURROGATE_SOURCE);
const HAS_VARIATION_SELECTOR_RE = new RegExp(VARIATION_SELECTOR_SOURCE, 'u');
const HAS_INVISIBLE_RE = new RegExp(INVISIBLE_STRIP_SOURCE, 'u');

function hasUnsafeTimestampChar(value: string): boolean {
  return (
    HAS_LINE_BREAK_RE.test(value) ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    HAS_VARIATION_SELECTOR_RE.test(value) ||
    HAS_INVISIBLE_RE.test(value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeRetentionChoice(value: unknown, allowed: ReadonlySet<number>): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
  const normalized = value === 0 ? 0 : value;
  return allowed.has(normalized) ? normalized : null;
}

export function cleanTemplateText(raw: string): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(LINE_BREAK_RE, ' ')
    .replace(VARIATION_SELECTOR_RE, '')
    .replace(INVISIBLE_STRIP_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function meetingSettingsProblem(
  s: { audioRetentionDays: number; videoRetentionDays: number; textRetentionDays?: number } | null | undefined,
): string | null {
  if (!isRecord(s)) return 'invalid_settings';
  const audio = normalizeRetentionChoice(s.audioRetentionDays, AUDIO_RETENTION_SET);
  const video = normalizeRetentionChoice(s.videoRetentionDays, VIDEO_RETENTION_SET);
  if (audio === null || video === null) return 'invalid_settings';
  if ('textRetentionDays' in s && normalizeRetentionChoice(s.textRetentionDays, TEXT_RETENTION_SET) === null) {
    return 'invalid_settings';
  }
  return video > Math.max(audio, 7) ? 'video_longer_than_audio' : null;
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

export function removeDiacritics(s: string): string {
  if (typeof s !== 'string') return '';
  return cleanTemplateText(s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

export function buildOrgSettingsPayload(
  raw: unknown,
): { ok: true; payload: MeetingSettings } | { ok: false; reason: 'invalid-input' } {
  if (!isRecord(raw)) return { ok: false, reason: 'invalid-input' };
  const audioRetentionDays = normalizeRetentionChoice(raw.audioRetentionDays, AUDIO_RETENTION_SET);
  const videoRetentionDays = normalizeRetentionChoice(raw.videoRetentionDays, VIDEO_RETENTION_SET);
  const textRetentionDays = normalizeRetentionChoice(raw.textRetentionDays, TEXT_RETENTION_SET);
  if (audioRetentionDays === null || videoRetentionDays === null || textRetentionDays === null) {
    return { ok: false, reason: 'invalid-input' };
  }
  const payload: MeetingSettings = {
    audioRetentionDays,
    videoRetentionDays,
    textRetentionDays,
  };
  if (meetingSettingsProblem(payload) !== null) {
    return { ok: false, reason: 'invalid-input' };
  }
  return { ok: true, payload };
}

export function buildOrgConsentPolicyPayload(
  policy: unknown,
): { ok: true; payload: MeetingConsentPolicyState } | { ok: false; reason: 'invalid-input' } {
  if (policy !== 'standard' && policy !== 'strict') {
    return { ok: false, reason: 'invalid-input' };
  }
  return { ok: true, payload: { policy } };
}

export function buildOrgMinutesEsignPayload(
  enabled: unknown,
): { ok: true; payload: MeetingMinutesEsignState } | { ok: false; reason: 'invalid-input' } {
  if (typeof enabled !== 'boolean') {
    return { ok: false, reason: 'invalid-input' };
  }
  return { ok: true, payload: { enabled } };
}

function validateTemplateBody(
  rawName: unknown,
  rawSections: unknown,
  allowKeys: boolean,
): { name: string; sections: TemplateSectionInput[] } | null {
  if (typeof rawName !== 'string') return null;
  const name = cleanTemplateText(rawName);
  if (name.length < 1 || name.length > TEMPLATE_NAME_MAX) return null;

  if (!Array.isArray(rawSections)) return null;
  if (rawSections.length < SECTIONS_MIN || rawSections.length > SECTIONS_MAX) return null;

  const sections: TemplateSectionInput[] = [];
  const seenTitles = new Set<string>();
  const seenKeys = new Set<string>();

  for (const entry of rawSections) {
    if (!isRecord(entry)) return null;
    if (typeof entry.title !== 'string' || typeof entry.hint !== 'string') return null;

    const title = cleanTemplateText(entry.title);
    if (title.length < 1 || title.length > SECTION_TITLE_MAX) return null;

    const titleKey = title.toLowerCase();
    if (seenTitles.has(titleKey)) return null;
    seenTitles.add(titleKey);

    const hint = cleanTemplateText(entry.hint);
    if (hint.length > SECTION_HINT_MAX) return null;

    if (entry.key !== undefined) {
      if (!allowKeys) return null;
      if (typeof entry.key !== 'string' || !SECTION_KEY_RE.test(entry.key)) return null;
      if (seenKeys.has(entry.key)) return null;
      seenKeys.add(entry.key);
      sections.push({ key: entry.key, title, hint });
    } else {
      sections.push({ title, hint });
    }
  }

  return { name, sections };
}

export function buildOrgTemplateCreatePayload(input: {
  name: string;
  sections: TemplateSectionInput[];
}): { ok: true; payload: TemplateInput } | { ok: false; reason: 'invalid-input' } {
  if (!isRecord(input)) return { ok: false, reason: 'invalid-input' };
  const body = validateTemplateBody(input.name, input.sections, false);
  if (!body) return { ok: false, reason: 'invalid-input' };
  return { ok: true, payload: body };
}

export function buildOrgTemplateUpdatePayload(input: {
  templateId: string;
  name: string;
  sections: TemplateSectionInput[];
}):
  | { ok: true; payload: { templateId: string; name: string; sections: TemplateSectionInput[] } }
  | { ok: false; reason: 'invalid-input' } {
  if (!isRecord(input)) return { ok: false, reason: 'invalid-input' };
  if (typeof input.templateId !== 'string' || !isValidUuid(input.templateId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  const body = validateTemplateBody(input.name, input.sections, true);
  if (!body) return { ok: false, reason: 'invalid-input' };
  return {
    ok: true,
    payload: {
      templateId: input.templateId,
      name: body.name,
      sections: body.sections,
    },
  };
}

export function buildOrgTemplateArchivePayload(
  templateId: unknown,
): { ok: true; payload: { templateId: string } } | { ok: false; reason: 'invalid-input' } {
  if (typeof templateId !== 'string' || !isValidUuid(templateId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  return { ok: true, payload: { templateId } };
}

export function sanitizeMeetingSettings(raw: unknown): MeetingSettings | null {
  const built = buildOrgSettingsPayload(raw);
  return built.ok ? built.payload : null;
}

export function sanitizeMeetingConsentPolicy(raw: unknown): MeetingConsentPolicyState | null {
  if (!isRecord(raw)) return null;
  const built = buildOrgConsentPolicyPayload(raw.policy);
  return built.ok ? built.payload : null;
}

export function sanitizeMeetingMinutesEsign(raw: unknown): MeetingMinutesEsignState | null {
  if (!isRecord(raw)) return null;
  const built = buildOrgMinutesEsignPayload(raw.enabled);
  return built.ok ? built.payload : null;
}

export function sanitizeOrgAdminTemplates(
  raw: unknown,
): { templates: MinutesTemplateView[] } | null {
  if (!isRecord(raw) || !Array.isArray(raw.templates)) return null;

  const templates: MinutesTemplateView[] = [];
  const seenTemplateIds = new Set<string>();

  for (const entry of raw.templates) {
    if (!isRecord(entry)) return null;
    if (typeof entry.id !== 'string' || !isValidUuid(entry.id)) return null;
    const idLower = entry.id.toLowerCase();
    if (seenTemplateIds.has(idLower)) return null;
    seenTemplateIds.add(idLower);

    if (typeof entry.name !== 'string') return null;
    const name = cleanTemplateText(entry.name);
    if (name.length === 0 || Array.from(name).length > TEMPLATE_NAME_MAX) return null;

    if (typeof entry.archived !== 'boolean') return null;
    if (typeof entry.createdAt !== 'string' || typeof entry.updatedAt !== 'string') return null;
    if (hasUnsafeTimestampChar(entry.createdAt) || hasUnsafeTimestampChar(entry.updatedAt)) {
      return null;
    }
    const createdAt = entry.createdAt.trim();
    const updatedAt = entry.updatedAt.trim();
    if (createdAt === '' || updatedAt === '') {
      return null;
    }

    if (!Array.isArray(entry.sections)) return null;
    if (entry.sections.length < SECTIONS_MIN || entry.sections.length > SECTIONS_MAX) return null;

    const sections: MinutesTemplateView['sections'] = [];
    const seenKeys = new Set<string>();
    for (const sec of entry.sections) {
      if (!isRecord(sec)) return null;
      if (typeof sec.key !== 'string' || !SECTION_KEY_RE.test(sec.key)) return null;
      if (seenKeys.has(sec.key)) return null;
      seenKeys.add(sec.key);

      if (typeof sec.title !== 'string' || typeof sec.hint !== 'string') return null;
      const title = cleanTemplateText(sec.title);
      const hint = cleanTemplateText(sec.hint);
      if (title.length === 0 || Array.from(title).length > SECTION_TITLE_MAX) return null;
      if (Array.from(hint).length > SECTION_HINT_MAX) return null;

      sections.push({ key: sec.key, title, hint });
    }

    templates.push({
      id: entry.id,
      name,
      sections,
      archived: entry.archived,
      createdAt,
      updatedAt,
    });
  }

  return { templates };
}

export function sanitizeOrgTemplateCreated(raw: unknown): { templateId: string } | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.templateId !== 'string' || !isValidUuid(raw.templateId)) return null;
  if (raw.archived !== false) return null;
  return { templateId: raw.templateId };
}

export function sanitizeOrgTemplateMutationDone(
  raw: unknown,
  expectedTemplateId: string,
  expectedArchived: boolean,
): { ok: true } | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.templateId !== 'string' || !isValidUuid(raw.templateId)) return null;
  if (raw.templateId.toLowerCase() !== expectedTemplateId.toLowerCase()) return null;
  if (raw.archived !== expectedArchived) return null;
  return { ok: true };
}
