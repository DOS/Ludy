// SPDX-License-Identifier: AGPL-3.0-only
// Hermes regex safety and bounds-hardening regression tests for Mobile Meetings
// slice3y-model.ts and slice3z-model.ts (issue #11170):
// 1. Static source guard: zero ES2018 Unicode property escapes (\p{ / \P{) and zero regex lookbehinds ((?<= / (?<!).
// 2. slice3y-model.ts: Vietnamese/NFD/CJK letter detection, Unicode decimal digit counting,
//    lone-surrogate and invisible/BiDi/format control scrubbing.
// 3. slice3z-model.ts: Unicode code-point length alignment in validateTemplateBody,
//    optional textRetentionDays: undefined handling, template scan cap (200),
//    strict ISO-8601 calendar timestamp validation, and UUID trim/validate/lowercase normalization.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildGlossaryAddPayload,
  buildMeetingReminderDraft,
  cleanGlossaryTermText,
  GLOSSARY_TERM_MAX,
  glossaryTermProblem,
  sanitizeGlossaryTerms,
  sanitizeOrgMinutesLinks,
  sanitizeReminderShareText,
} from '../src/screens/meetings/slice3y-model.ts';
import {
  buildOrgTemplateArchivePayload,
  buildOrgTemplateCreatePayload,
  buildOrgTemplateUpdatePayload,
  cleanTemplateText,
  meetingSettingsProblem,
  removeDiacritics,
  sanitizeOrgAdminTemplates,
  sanitizeOrgTemplateCreated,
  sanitizeOrgTemplateMutationDone,
  SECTION_HINT_MAX,
  SECTION_TITLE_MAX,
  TEMPLATE_NAME_MAX,
  TEMPLATES_ACTIVE_MAX,
  TEMPLATES_ADMIN_LIST_MAX,
} from '../src/screens/meetings/slice3z-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const VALID_ISO = '2026-12-20T08:00:00.000Z';

function makeValidTemplateView(index: number, overrides: Record<string, unknown> = {}) {
  const suffix = String(index).padStart(12, '0');
  return {
    id: `00000000-0000-4000-8000-${suffix}`,
    name: `Template ${index}`,
    sections: [{ key: 's1', title: 'Mục 1', hint: 'Gợi ý' }],
    archived: index > TEMPLATES_ACTIVE_MAX,
    createdAt: VALID_ISO,
    updatedAt: VALID_ISO,
    ...overrides,
  };
}

describe('Mobile Meetings slice3y & slice3z Hermes static source guard (#11170)', () => {
  const targets = [
    'src/screens/meetings/slice3y-model.ts',
    'src/screens/meetings/slice3z-model.ts',
  ] as const;

  // Build forbidden Hermes-crashing tokens dynamically so this guard itself stays readable.
  const forbiddenTokens = [
    `\\${'p'}{`,
    `\\${'P'}{`,
    `(?<${'='}`,
    `(?<${'!'}`,
  ] as const;

  it('contains zero ES2018 Unicode property escapes and zero regex lookbehinds in both model files', () => {
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    for (const relPath of targets) {
      const src = readFileSync(join(MOBILE_ROOT, relPath), 'utf8');
      for (const token of forbiddenTokens) {
        expect(src, `${relPath} must not contain ${token}`).not.toContain(token);
      }
      expect(src, `${relPath} must not contain em dash`).not.toContain('\u2014');
      expect(src, `${relPath} must not import contract package`).not.toContain(forbiddenContract);
    }
  });
});

describe('slice3y-model.ts Hermes-safe Unicode classification and scrubbing (#11170)', () => {
  it('detects Vietnamese NFC/NFD, Latin Extended, CJK, Greek, and Cyrillic letters and rejects letterless inputs', () => {
    const validTerms = [
      'Ludy OS',
      'Họp quý 4',
      'Họp quý 4'.normalize('NFD'),
      'Đơn hàng',
      'điện tử',
      'Ước tính',
      '東京支社',
      '회의록',
      'Αλφα',
      'Привет',
      'สวัสดี',
      'A',
      'Հայերեն',
      'ქართული',
      'தமிழ்',
      'မြန်မာ',
      'አማርኛ',
      'ἀνδρός',
      '\u1100',
      '々',
      'བོད་',
      'ᠮᠣᠩᠭᠣᠯ',
      'ᏣᎳᎩ',
    ];
    for (const term of validTerms) {
      expect(glossaryTermProblem(term), term).toBeNull();
    }

    const noLetterTerms = ['1234', '---', '🚀🎉', '.,!?', '\u0301', '99%', '\u03f6', '\ua720'];
    for (const term of noLetterTerms) {
      expect(glossaryTermProblem(term), term).toBe('no-letter');
    }
  });

  it('counts Unicode decimal digits across scripts and NFKC-folded digits accurately', () => {
    // 4 digits allowed across ASCII, fullwidth, superscript, Arabic-Indic, Devanagari, Thai, and Math Bold.
    expect(glossaryTermProblem('SKU 1234')).toBeNull();
    expect(glossaryTermProblem('SKU ０１２３')).toBeNull();
    expect(glossaryTermProblem('SKU ¹²³⁴')).toBeNull();
    expect(glossaryTermProblem('SKU ٠١٢٣')).toBeNull();
    expect(glossaryTermProblem('SKU ०१२३')).toBeNull();
    expect(glossaryTermProblem('SKU ๐๑๒๓')).toBeNull();
    expect(glossaryTermProblem('SKU 𝟎𝟏𝟐𝟑')).toBeNull();

    // 5 digits rejected across all scripts and compatibility digits.
    expect(glossaryTermProblem('SKU 12345')).toBe('too-many-digits');
    expect(glossaryTermProblem('SKU ０１２３４')).toBe('too-many-digits');
    expect(glossaryTermProblem('SKU ¹²³⁴⁵')).toBe('too-many-digits');
    expect(glossaryTermProblem('SKU ①②③④⑤')).toBe('too-many-digits');
    expect(glossaryTermProblem('SKU ٠١٢٣٤')).toBe('too-many-digits');
    expect(glossaryTermProblem('SKU ०१२३४')).toBe('too-many-digits');
    expect(glossaryTermProblem('SKU ๐๑๒๓๔')).toBe('too-many-digits');
    expect(glossaryTermProblem('SKU 𝟎𝟏𝟐𝟑𝟒')).toBe('too-many-digits');
  });

  it('rejects lone surrogates and invisible/BiDi/tag/control chars directly and scrubs them cleanly in builders', () => {
    const controlSamples = [
      'Ludy\ud800OS',
      'Ludy\udc00OS',
      '\ud800Ludy',
      'Ludy\udbff',
      'Ludy\u0007OS',
      'Ludy\u00adOS',
      'Ludy\u034fOS',
      'Ludy\u061cOS',
      'Ludy\u200bOS',
      'Ludy\u202eOS',
      'Ludy\u2066OS',
      'Ludy\u2800OS',
      'Ludy\u3164OS',
      'Ludy\ufeffOS',
      'Ludy\u{1d173}OS',
      'Ludy\u{e0041}OS',
    ];
    for (const sample of controlSamples) {
      expect(glossaryTermProblem(sample), sample).toBe('control');
    }

    // Valid astral emoji stays intact and counts as 1 code point.
    expect(glossaryTermProblem(`Ludy 🚀${'a'.repeat(GLOSSARY_TERM_MAX - 6)}`)).toBeNull();
    expect(glossaryTermProblem(`Ludy 🚀${'a'.repeat(GLOSSARY_TERM_MAX - 5)}`)).toBe('too-long');

    // Cleaning replaces lone surrogates and invisibles while keeping valid astral pairs and NFC Vietnamese.
    expect(cleanGlossaryTermText('  Họp\u200b \ud800báo\udc00 giá \u{e0041}🚀  '.normalize('NFD'))).toBe(
      'Họp báo giá 🚀',
    );
    expect(buildGlossaryAddPayload('Ludy\u202e\ud800OS\u{1d173}')).toEqual({
      ok: true,
      payload: { term: 'Ludy OS' },
    });

    // Reminder draft and share text strip Format (Cf) like U+0600, braces, lone surrogates, and UUIDs.
    const draft = buildMeetingReminderDraft({
      title: `Gửi\u0600 báo\ud800 giá\u{e0041} {role} 🚀 ${UUID_1}`,
      dueOn: '2026-12-10',
      labels: {
        greeting: 'Chào\u202e anh/chị,',
        line: (title, due) => `Nhắc: ${title} (${due})`,
        closing: 'Cảm ơn\u200b!',
      },
    });
    expect(draft.ok).toBe(true);
    expect(draft.text).toBe('Chào anh/chị,\n\nNhắc: Gửi báo giá role 🚀 (10/12/2026)\n\nCảm ơn !');

    const share = sanitizeReminderShareText(
      `Dòng 1\u0600\ud800 {x} 🚀\r\n\r\nDòng 2\u202e ${UUID_2}\n\n\nDòng 3\u{e0041}`,
    );
    expect(share).toBe('Dòng 1 x 🚀\n\nDòng 2\n\nDòng 3');
  });

  it('rejects lone surrogates and invisible controls inside timestamps for glossary and org links', () => {
    expect(
      sanitizeGlossaryTerms({
        terms: [
          {
            id: UUID_1,
            term: 'Ludy OS',
            createdAt: `${VALID_ISO}\ud800`,
            updatedAt: VALID_ISO,
          },
          {
            id: UUID_2,
            term: 'Valid',
            createdAt: VALID_ISO,
            updatedAt: VALID_ISO,
          },
        ],
      })?.terms.map((t) => t.id),
    ).toEqual([UUID_2]);

    expect(
      sanitizeOrgMinutesLinks({
        items: [
          {
            id: UUID_1,
            meetingId: UUID_2,
            meetingTitle: 'Hidden',
            canOpenMeeting: true,
            createdByName: 'Minh',
            createdAt: `${VALID_ISO}\u202e`,
            expiresAt: VALID_ISO,
            views: 1,
            firstViewedAt: null,
          },
        ],
      })?.items,
    ).toEqual([]);
  });
});

describe('slice3z-model.ts Hermes-safe helpers and bounds hardening (#11170)', () => {
  it('cleans lone surrogates, variation selectors, controls, and format chars without lookbehinds or property escapes', () => {
    expect(
      cleanTemplateText(
        ' \u202eH\u0600ọp\ufe0f\u{e0100}\ud800 \r\n\t\u2028báo\udc00 \u{1d173}\u{e0041}giá 🚀 ',
      ),
    ).toBe('Họp báo giá 🚀');
    expect(removeDiacritics('Đề\u0600 xuất\ud800\ufe0f \u202eKẾ HOẠCH\u{e0100}'.normalize('NFD'))).toBe(
      'de xuat ke hoach',
    );
  });

  it('matches server zClean UTF-16 length on write while keeping code-point read acceptance in sanitizeOrgAdminTemplates', () => {
    // Write side (validateTemplateBody) enforces UTF-16 .length to match kernel-contract zClean.
    const exactUtf16Name = `${'a'.repeat(TEMPLATE_NAME_MAX - 2)}😀`;
    const exactUtf16Title = `${'b'.repeat(SECTION_TITLE_MAX - 2)}🚀`;
    const exactUtf16Hint = `${'c'.repeat(SECTION_HINT_MAX - 2)}📌`;

    expect(exactUtf16Name.length).toBe(TEMPLATE_NAME_MAX);
    expect(exactUtf16Title.length).toBe(SECTION_TITLE_MAX);
    expect(exactUtf16Hint.length).toBe(SECTION_HINT_MAX);

    const created = buildOrgTemplateCreatePayload({
      name: exactUtf16Name,
      sections: [{ title: exactUtf16Title, hint: exactUtf16Hint }],
    });
    expect(created).toEqual({
      ok: true,
      payload: {
        name: exactUtf16Name,
        sections: [{ title: exactUtf16Title, hint: exactUtf16Hint }],
      },
    });

    const updated = buildOrgTemplateUpdatePayload({
      templateId: UUID_1,
      name: exactUtf16Name,
      sections: [{ key: 's1', title: exactUtf16Title, hint: exactUtf16Hint }],
    });
    expect(updated.ok).toBe(true);

    // 79 ASCII + 1 astral emoji = 80 code points / 81 UTF-16 units: rejected on write (parity with server zClean).
    const overUtf16Name = `${'a'.repeat(TEMPLATE_NAME_MAX - 1)}😀`;
    expect(Array.from(overUtf16Name).length).toBe(TEMPLATE_NAME_MAX);
    expect(overUtf16Name.length).toBe(TEMPLATE_NAME_MAX + 1);
    expect(
      buildOrgTemplateCreatePayload({
        name: overUtf16Name,
        sections: [{ title: 'Mục 1', hint: '' }],
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      buildOrgTemplateCreatePayload({
        name: 'Valid',
        sections: [{ title: `${'b'.repeat(SECTION_TITLE_MAX - 1)}🚀`, hint: '' }],
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      buildOrgTemplateCreatePayload({
        name: 'Valid',
        sections: [{ title: 'Mục 1', hint: `${'c'.repeat(SECTION_HINT_MAX - 1)}📌` }],
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    // Read side (sanitizeOrgAdminTemplates) still measures by code points so display never splits surrogate pairs.
    const readBack = sanitizeOrgAdminTemplates({
      templates: [makeValidTemplateView(1, { name: overUtf16Name })],
    });
    expect(readBack?.templates[0]?.name).toBe(overUtf16Name);
  });

  it('treats explicit textRetentionDays: undefined as omitted in meetingSettingsProblem', () => {
    expect(
      meetingSettingsProblem({
        audioRetentionDays: 30,
        videoRetentionDays: 7,
        textRetentionDays: undefined,
      }),
    ).toBeNull();
    expect(
      meetingSettingsProblem({
        audioRetentionDays: 0,
        videoRetentionDays: 30,
        textRetentionDays: undefined,
      }),
    ).toBe('video_longer_than_audio');

    // Non-undefined invalid values still fail closed.
    expect(
      meetingSettingsProblem({
        audioRetentionDays: 30,
        videoRetentionDays: 7,
        textRetentionDays: null as unknown as number,
      }),
    ).toBe('invalid_settings');
    expect(
      meetingSettingsProblem({
        audioRetentionDays: 30,
        videoRetentionDays: 7,
        textRetentionDays: 15,
      }),
    ).toBe('invalid_settings');
  });

  it('caps scanned/returned templates in sanitizeOrgAdminTemplates and enforces strict ISO-8601 calendar timestamps', () => {
    expect(TEMPLATES_ADMIN_LIST_MAX).toBe(TEMPLATES_ACTIVE_MAX * 4);
    expect(TEMPLATES_ADMIN_LIST_MAX).toBe(200);

    // 250 server-ordered templates (50 active first, then 200 archived, matching archived_at ASC NULLS FIRST)
    // are capped to TEMPLATES_ADMIN_LIST_MAX (200), preserving all 50 active templates and not scanning past index 199.
    const oversized: unknown[] = Array.from({ length: TEMPLATES_ADMIN_LIST_MAX + 50 }, (_, i) =>
      i < TEMPLATES_ADMIN_LIST_MAX
        ? makeValidTemplateView(i + 1, { archived: i >= TEMPLATES_ACTIVE_MAX })
        : { invalidBeyondCap: true },
    );
    const capped = sanitizeOrgAdminTemplates({ templates: oversized });
    expect(capped).not.toBeNull();
    expect(capped?.templates).toHaveLength(TEMPLATES_ADMIN_LIST_MAX);
    expect(capped?.templates.filter((t) => !t.archived)).toHaveLength(TEMPLATES_ACTIVE_MAX);

    // Realistic server payload using Date.prototype.toISOString() (modules/meetings/src/minutes-templates.ts:167-168)
    // plus valid leap-day, fractional-second, and timezone-offset ISO timestamps.
    const serverIso = new Date('2026-12-20T08:15:30.456Z').toISOString();
    const validTimestamps = sanitizeOrgAdminTemplates({
      templates: [
        makeValidTemplateView(1, {
          id: `  ${UUID_1.toUpperCase()}  `,
          createdAt: serverIso,
          updatedAt: '2026-12-20T12:30:45+07:00',
        }),
        makeValidTemplateView(2, {
          id: UUID_2,
          createdAt: '2024-02-29T05:00:00.123456Z',
          updatedAt: serverIso,
        }),
      ],
    });
    expect(validTimestamps?.templates[0]?.id).toBe(UUID_1);
    expect(validTimestamps?.templates[0]?.createdAt).toBe('2026-12-20T08:15:30.456Z');
    expect(validTimestamps?.templates[0]?.updatedAt).toBe('2026-12-20T12:30:45+07:00');
    expect(validTimestamps?.templates[1]?.createdAt).toBe('2024-02-29T05:00:00.123456Z');

    // Non-ISO, date-only, missing-offset, impossible Gregorian dates, out-of-range times/offsets, and unsafe chars fail closed.
    const badTimestamps = [
      'not-a-timestamp',
      '2026-12-20',
      '2026-12-20T08:00:00',
      '2026-12-20t08:00:00z',
      '2026-02-29T00:00:00.000Z',
      '2026-04-31T00:00:00.000Z',
      '2026-12-20T24:00:00.000Z',
      '2026-12-20T08:60:00.000Z',
      '2026-12-20T08:00:60.000Z',
      '2026-12-20T08:00:00+25:00',
      '2026-12-20T08:00:00+07:60',
      `${VALID_ISO}\ud800`,
      `${VALID_ISO}\ufe0f`,
      `${VALID_ISO}\u0600`,
    ];
    for (const badTs of badTimestamps) {
      expect(
        sanitizeOrgAdminTemplates({ templates: [makeValidTemplateView(1, { createdAt: badTs })] }),
        `createdAt=${badTs}`,
      ).toBeNull();
      expect(
        sanitizeOrgAdminTemplates({ templates: [makeValidTemplateView(1, { updatedAt: badTs })] }),
        `updatedAt=${badTs}`,
      ).toBeNull();
    }
  });

  it('trims, validates, and lowercases UUIDs across template builders and mutation sanitizers', () => {
    const paddedUpper = `  ${UUID_1.toUpperCase()}  `;

    expect(
      buildOrgTemplateUpdatePayload({
        templateId: paddedUpper,
        name: 'Biên bản',
        sections: [{ key: 's1', title: 'Mục 1', hint: '' }],
      }),
    ).toEqual({
      ok: true,
      payload: {
        templateId: UUID_1,
        name: 'Biên bản',
        sections: [{ key: 's1', title: 'Mục 1', hint: '' }],
      },
    });

    expect(buildOrgTemplateArchivePayload(paddedUpper)).toEqual({
      ok: true,
      payload: { templateId: UUID_1 },
    });

    expect(sanitizeOrgTemplateCreated({ templateId: paddedUpper, archived: false })).toEqual({
      templateId: UUID_1,
    });

    expect(
      sanitizeOrgTemplateMutationDone({ templateId: paddedUpper, archived: false }, UUID_1, false),
    ).toEqual({ ok: true });
    expect(
      sanitizeOrgTemplateMutationDone({ templateId: UUID_1, archived: true }, paddedUpper, true),
    ).toEqual({ ok: true });

    // Malformed expectedTemplateId or control-injected UUIDs fail closed.
    expect(
      sanitizeOrgTemplateMutationDone({ templateId: UUID_1, archived: true }, 'not-a-uuid', true),
    ).toBeNull();
    expect(buildOrgTemplateArchivePayload(`\n${UUID_1}`)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(buildOrgTemplateArchivePayload(`\ufeff${UUID_1}`)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(
      sanitizeOrgTemplateMutationDone({ templateId: `\u202e${UUID_1}`, archived: true }, UUID_1, true),
    ).toBeNull();
  });
});
