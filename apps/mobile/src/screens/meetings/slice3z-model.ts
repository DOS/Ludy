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
export const TEMPLATES_ADMIN_LIST_MAX = TEMPLATES_ACTIVE_MAX * 4;
export const SECTIONS_MAX = 8;
export const SECTIONS_MIN = 1;

const AUDIO_RETENTION_SET: ReadonlySet<number> = new Set<number>(MEETING_AUDIO_RETENTION_CHOICES);
const VIDEO_RETENTION_SET: ReadonlySet<number> = new Set<number>(MEETING_VIDEO_RETENTION_CHOICES);
const TEXT_RETENTION_SET: ReadonlySet<number> = new Set<number>(MEETING_TEXT_RETENTION_CHOICES);

const SECTION_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

// Hermes-safe UTF-16 code-unit helpers (zero ES2018 Unicode property escapes and zero regex lookbehinds).
function isLineBreakOrTabCodePoint(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0b ||
    cp === 0x0c ||
    cp === 0x0d ||
    cp === 0x85 ||
    cp === 0x2028 ||
    cp === 0x2029
  );
}

function isVariationSelectorCodePoint(cp: number): boolean {
  return (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
}

function isControlCodePoint(cp: number): boolean {
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f);
}

// Exact code-point predicate for Unicode General Category Format (Cf).
function isFormatCodePoint(cp: number): boolean {
  return (
    cp === 0x00ad ||
    (cp >= 0x0600 && cp <= 0x0605) ||
    cp === 0x061c ||
    cp === 0x06dd ||
    cp === 0x070f ||
    cp === 0x0890 ||
    cp === 0x0891 ||
    cp === 0x08e2 ||
    cp === 0x180e ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    (cp >= 0x2066 && cp <= 0x206f) ||
    cp === 0xfeff ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    cp === 0x110bd ||
    cp === 0x110cd ||
    (cp >= 0x13430 && cp <= 0x1343f) ||
    (cp >= 0x1bca0 && cp <= 0x1bca3) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    cp === 0xe0001 ||
    (cp >= 0xe0020 && cp <= 0xe007f)
  );
}

function isStrippedInvisibleCodePoint(cp: number): boolean {
  return (
    isControlCodePoint(cp) ||
    isFormatCodePoint(cp) ||
    cp === 0x034f ||
    cp === 0x115f ||
    cp === 0x1160 ||
    (cp >= 0x180b && cp <= 0x180e) ||
    cp === 0x2065 ||
    cp === 0x2800 ||
    cp === 0x3164 ||
    cp === 0xffa0 ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f)
  );
}

function hasUnsafeChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      if (isVariationSelectorCodePoint(cp) || isStrippedInvisibleCodePoint(cp)) return true;
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
    if (
      isLineBreakOrTabCodePoint(code) ||
      isVariationSelectorCodePoint(code) ||
      isStrippedInvisibleCodePoint(code)
    ) {
      return true;
    }
  }
  return false;
}

function parseCalendarYmd(raw: string): boolean {
  const match = ISO_DAY_RE.exec(raw);
  if (!match?.[1] || !match[2] || !match[3]) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const time = Date.UTC(year, month - 1, day);
  if (!Number.isFinite(time)) return false;
  const probe = new Date(time);
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

// Server meetings.template.list (modules/meetings/src/minutes-templates.ts:167-168) always emits
// Date.prototype.toISOString() strings; this mirrors slice3y-model.ts ISO_TIMESTAMP_RE.
function sanitizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || hasUnsafeChar(value)) return null;
  const trimmed = value.trim();
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3] || !match[4]) return null;
  if (!parseCalendarYmd(match[1])) return null;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4]);
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (match[7] !== undefined) {
    const offsetHour = Number(match[7]);
    const offsetMinute = match[8] !== undefined ? Number(match[8]) : 0;
    if (offsetHour > 23 || offsetMinute > 59) return null;
  }
  return trimmed;
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function normalizeUuid(value: unknown): string | null {
  if (typeof value !== 'string' || hasUnsafeChar(value)) return null;
  const trimmed = value.trim().toLowerCase();
  return isValidUuid(trimmed) ? trimmed : null;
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
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (isVariationSelectorCodePoint(cp) || isStrippedInvisibleCodePoint(cp)) {
            out += raw.slice(chunkStart, i);
            chunkStart = i + 2;
          }
          i += 1;
          continue;
        }
      }
      out += raw.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += raw.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (isLineBreakOrTabCodePoint(code)) {
      out += `${raw.slice(chunkStart, i)} `;
      chunkStart = i + 1;
      continue;
    }
    if (isVariationSelectorCodePoint(code) || isStrippedInvisibleCodePoint(code)) {
      out += raw.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  const scrubbed = chunkStart === 0 ? raw : out + raw.slice(chunkStart);
  return scrubbed.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

export function meetingSettingsProblem(
  s: { audioRetentionDays: number; videoRetentionDays: number; textRetentionDays?: number } | null | undefined,
): string | null {
  if (!isRecord(s)) return 'invalid_settings';
  const audio = normalizeRetentionChoice(s.audioRetentionDays, AUDIO_RETENTION_SET);
  const video = normalizeRetentionChoice(s.videoRetentionDays, VIDEO_RETENTION_SET);
  if (audio === null || video === null) return 'invalid_settings';
  if (
    s.textRetentionDays !== undefined &&
    normalizeRetentionChoice(s.textRetentionDays, TEXT_RETENTION_SET) === null
  ) {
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
  // Match packages/kernel-contract/src/meeting-minutes-templates.ts zClean (Zod UTF-16 .length)
  // so astral emoji inputs that exceed server limits are rejected client-side before RPC.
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
  const templateId = normalizeUuid(input.templateId);
  if (templateId === null) {
    return { ok: false, reason: 'invalid-input' };
  }
  const body = validateTemplateBody(input.name, input.sections, true);
  if (!body) return { ok: false, reason: 'invalid-input' };
  return {
    ok: true,
    payload: {
      templateId,
      name: body.name,
      sections: body.sections,
    },
  };
}

export function buildOrgTemplateArchivePayload(
  templateId: unknown,
): { ok: true; payload: { templateId: string } } | { ok: false; reason: 'invalid-input' } {
  const normalized = normalizeUuid(templateId);
  if (normalized === null) {
    return { ok: false, reason: 'invalid-input' };
  }
  return { ok: true, payload: { templateId: normalized } };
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
  // Bound scanned/returned entries for mobile CPU/memory safety (#11170).
  // Server meetings.template.list (modules/meetings/src/minutes-templates.ts:77,161) caps active
  // templates at TEMPLATES_ACTIVE_MAX (50) and orders rows `archived_at ASC NULLS FIRST`, so all
  // active templates always precede archived ones and activeCount is never under-counted by this cap.
  const scanLimit = Math.min(raw.templates.length, TEMPLATES_ADMIN_LIST_MAX);

  for (let i = 0; i < scanLimit; i += 1) {
    const entry = raw.templates[i];
    if (!isRecord(entry)) return null;
    const id = normalizeUuid(entry.id);
    if (id === null || seenTemplateIds.has(id)) return null;
    seenTemplateIds.add(id);

    if (typeof entry.name !== 'string') return null;
    const name = cleanTemplateText(entry.name);
    const nameLen = codePointLength(name);
    if (nameLen === 0 || nameLen > TEMPLATE_NAME_MAX) return null;

    if (typeof entry.archived !== 'boolean') return null;
    const createdAt = sanitizeIsoTimestamp(entry.createdAt);
    const updatedAt = sanitizeIsoTimestamp(entry.updatedAt);
    if (createdAt === null || updatedAt === null) {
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
      const titleLen = codePointLength(title);
      if (titleLen === 0 || titleLen > SECTION_TITLE_MAX) return null;
      if (codePointLength(hint) > SECTION_HINT_MAX) return null;

      sections.push({ key: sec.key, title, hint });
    }

    templates.push({
      id,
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
  const templateId = normalizeUuid(raw.templateId);
  if (templateId === null) return null;
  if (raw.archived !== false) return null;
  return { templateId };
}

export function sanitizeOrgTemplateMutationDone(
  raw: unknown,
  expectedTemplateId: string,
  expectedArchived: boolean,
): { ok: true } | null {
  if (!isRecord(raw)) return null;
  const expectedId = normalizeUuid(expectedTemplateId);
  if (expectedId === null) return null;
  const actualId = normalizeUuid(raw.templateId);
  if (actualId === null || actualId !== expectedId) return null;
  if (raw.archived !== expectedArchived) return null;
  return { ok: true };
}
