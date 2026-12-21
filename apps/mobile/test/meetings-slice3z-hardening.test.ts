// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for Meetings Slice 3z (issue #10981):
// 1. Frozen retention choices and fail-closed meetingSettingsProblem.
// 2. Defensive NFC cleanTemplateText and removeDiacritics (variation selectors, bidi, controls, surrogates, non-strings).
// 3. Explicit viewer/member/offline RBAC gates across all 8 Slice 3z actions with zero RPCs on denial.
// 4. Strict client-side input validation across all 6 mutations with zero RPCs on invalid-input.
// 5. Strict RPC response sanitization across all 8 actions returning { ok: false, reason: 'refused' }.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { OrgRole } from '../src/screens/conversations/model.ts';
import {
  archiveOrgTemplate,
  createOrgTemplate,
  loadOrgAdminTemplates,
  loadOrgSettingsGovernance,
  setOrgConsentPolicy,
  setOrgMinutesEsign,
  setOrgSettings,
  updateOrgTemplate,
} from '../src/screens/meetings/actions.ts';
import {
  buildOrgConsentPolicyPayload,
  buildOrgMinutesEsignPayload,
  buildOrgSettingsPayload,
  buildOrgTemplateArchivePayload,
  buildOrgTemplateCreatePayload,
  buildOrgTemplateUpdatePayload,
  cleanTemplateText,
  MEETING_AUDIO_RETENTION_CHOICES,
  MEETING_TEXT_RETENTION_CHOICES,
  MEETING_VIDEO_RETENTION_CHOICES,
  meetingSettingsProblem,
  removeDiacritics,
  sanitizeMeetingConsentPolicy,
  sanitizeMeetingMinutesEsign,
  sanitizeMeetingSettings,
  sanitizeOrgAdminTemplates,
  sanitizeOrgTemplateCreated,
  sanitizeOrgTemplateMutationDone,
  SECTION_HINT_MAX,
  SECTION_TITLE_MAX,
  SECTIONS_MAX,
  TEMPLATE_NAME_MAX,
} from '../src/screens/meetings/slice3z-model.ts';

const VALID_UUID_1 = '11111111-1111-4111-8111-111111111111';
const VALID_UUID_2 = '22222222-2222-4222-8222-222222222222';
const VALID_ISO = '2026-12-20T08:00:00.000Z';

function makeValidSettings() {
  return { audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: 365 };
}

function makeValidSection(title = 'Nội dung chính', hint = 'Tóm tắt ngắn gọn') {
  return { title, hint };
}

function makeValidTemplateView(overrides: Record<string, unknown> = {}) {
  return {
    id: VALID_UUID_1,
    name: 'Biên bản họp tuần',
    sections: [{ key: 's1', title: 'Nội dung chính', hint: 'Ghi ý chính' }],
    archived: false,
    createdAt: VALID_ISO,
    updatedAt: VALID_ISO,
    ...overrides,
  };
}

function createSpyClient() {
  const settingsGet = vi.fn(async (_input?: unknown) => makeValidSettings());
  const settingsSet = vi.fn(async (_input?: unknown) => makeValidSettings());
  const consentGet = vi.fn(async (_input?: unknown) => ({ policy: 'standard' as const }));
  const consentSet = vi.fn(async (_input?: unknown) => ({ policy: 'strict' as const }));
  const esignGet = vi.fn(async (_input?: unknown) => ({ enabled: false }));
  const esignSet = vi.fn(async (_input?: unknown) => ({ enabled: true }));
  const templateList = vi.fn(async (_input?: unknown) => ({ templates: [makeValidTemplateView()] }));
  const templateCreate = vi.fn(async (_input?: unknown) => ({
    templateId: VALID_UUID_1,
    archived: false,
  }));
  const templateUpdate = vi.fn(async (_input?: unknown) => ({
    templateId: VALID_UUID_1,
    archived: false,
  }));
  const templateArchive = vi.fn(async (_input?: unknown) => ({
    templateId: VALID_UUID_1,
    archived: true,
  }));

  const client = {
    meetings: {
      settings: { get: settingsGet, set: settingsSet },
      consentPolicy: { get: consentGet, set: consentSet },
      minutesEsign: { get: esignGet, set: esignSet },
      template: {
        list: templateList,
        create: templateCreate,
        update: templateUpdate,
        archive: templateArchive,
      },
    },
  };

  const allSpies = [
    settingsGet,
    settingsSet,
    consentGet,
    consentSet,
    esignGet,
    esignSet,
    templateList,
    templateCreate,
    templateUpdate,
    templateArchive,
  ];

  return {
    client: client as any,
    spies: {
      settingsGet,
      settingsSet,
      consentGet,
      consentSet,
      esignGet,
      esignSet,
      templateList,
      templateCreate,
      templateUpdate,
      templateArchive,
    },
    expectZeroRpcs() {
      for (const spy of allSpies) {
        expect(spy).not.toHaveBeenCalled();
      }
    },
  };
}

describe('Slice 3z hardening: frozen retention choices and fail-closed meetingSettingsProblem', () => {
  it('freezes all three retention choice arrays', () => {
    expect(Object.isFrozen(MEETING_AUDIO_RETENTION_CHOICES)).toBe(true);
    expect(Object.isFrozen(MEETING_VIDEO_RETENTION_CHOICES)).toBe(true);
    expect(Object.isFrozen(MEETING_TEXT_RETENTION_CHOICES)).toBe(true);

    expect(() => {
      (MEETING_AUDIO_RETENTION_CHOICES as unknown as number[]).push(180);
    }).toThrow(TypeError);
    expect(() => {
      (MEETING_VIDEO_RETENTION_CHOICES as unknown as number[])[0] = 99;
    }).toThrow(TypeError);
    expect(() => {
      (MEETING_TEXT_RETENTION_CHOICES as unknown as number[]).pop();
    }).toThrow(TypeError);
  });

  it('rejects nullish, malformed, non-finite, negative, non-integer, and unlisted retention settings fail-closed', () => {
    const badInputs: unknown[] = [
      null,
      undefined,
      'invalid',
      42,
      [],
      {},
      { audioRetentionDays: Number.NaN, videoRetentionDays: 7 },
      { audioRetentionDays: 30, videoRetentionDays: Number.NaN },
      { audioRetentionDays: Number.POSITIVE_INFINITY, videoRetentionDays: 30 },
      { audioRetentionDays: Number.NEGATIVE_INFINITY, videoRetentionDays: 7 },
      { audioRetentionDays: 30, videoRetentionDays: Number.POSITIVE_INFINITY },
      { audioRetentionDays: -7, videoRetentionDays: 7 },
      { audioRetentionDays: 30, videoRetentionDays: -7 },
      { audioRetentionDays: 30.5, videoRetentionDays: 7 },
      { audioRetentionDays: 30, videoRetentionDays: 7.2 },
      { audioRetentionDays: 14, videoRetentionDays: 7 },
      { audioRetentionDays: 30, videoRetentionDays: 14 },
      { audioRetentionDays: '30', videoRetentionDays: 7 },
      { audioRetentionDays: 30, videoRetentionDays: '7' },
      { audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: 15 },
      { audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: Number.NaN },
      { audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: null },
    ];

    for (const candidate of badInputs) {
      expect(meetingSettingsProblem(candidate as any)).toBe('invalid_settings');
    }

    // Valid choices that violate video <= max(audio, 7) still return video_longer_than_audio.
    expect(meetingSettingsProblem({ audioRetentionDays: 0, videoRetentionDays: 30 })).toBe(
      'video_longer_than_audio',
    );
    expect(meetingSettingsProblem({ audioRetentionDays: 7, videoRetentionDays: 30 })).toBe(
      'video_longer_than_audio',
    );

    // Valid combinations pass.
    expect(meetingSettingsProblem({ audioRetentionDays: 0, videoRetentionDays: 7 })).toBeNull();
    expect(meetingSettingsProblem({ audioRetentionDays: -0, videoRetentionDays: 7 })).toBeNull();
    expect(meetingSettingsProblem({ audioRetentionDays: 7, videoRetentionDays: 7 })).toBeNull();
    expect(meetingSettingsProblem({ audioRetentionDays: 30, videoRetentionDays: 30 })).toBeNull();
    expect(
      meetingSettingsProblem({ audioRetentionDays: 90, videoRetentionDays: 30, textRetentionDays: 730 }),
    ).toBeNull();
    expect(
      meetingSettingsProblem({ audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: undefined }),
    ).toBeNull();
  });
});

describe('Slice 3z hardening: defensive NFC cleanTemplateText and removeDiacritics', () => {
  it('handles non-string runtime inputs safely without throwing', () => {
    for (const bad of [null, undefined, 0, 123, true, {}, [], Symbol('x')]) {
      expect(cleanTemplateText(bad as unknown as string)).toBe('');
      expect(removeDiacritics(bad as unknown as string)).toBe('');
    }
  });

  it('normalizes to NFC and strips variation selectors, bidi, controls, fillers, and lone surrogates', () => {
    const nfd = 'Họp báo giá quý 1'.normalize('NFD');
    const nfc = 'Họp báo giá quý 1'.normalize('NFC');
    expect(nfd).not.toBe(nfc);
    expect(cleanTemplateText(nfd)).toBe(nfc);
    expect(Array.from(cleanTemplateText(nfd)).length).toBe(Array.from(nfc).length);

    // Variation selectors (U+FE00..U+FE0F and U+E0100..U+E01EF), bidi, zero-width, controls, fillers.
    const noisy =
      '\u202eH\u200bọp\ufe0f\ufe00 \u0007báo\u{e0100}\u{e01ef} \u2066giá\u2069\u00ad\u034f\u2800\u3164\ufeff\u{e0001}';
    expect(cleanTemplateText(noisy)).toBe('Họp báo giá');

    // Lone high/low surrogates stripped while valid surrogate pairs are preserved.
    expect(cleanTemplateText('A \ud800 B \ude00 C 😀')).toBe('A B C 😀');

    // Line breaks and tabs collapse into single spaces.
    expect(cleanTemplateText('Dòng 1\r\nDòng 2\tDòng 3\u2028Dòng 4\u2029Dòng 5')).toBe(
      'Dòng 1 Dòng 2 Dòng 3 Dòng 4 Dòng 5',
    );
  });

  it('scrubs invisible/bidi/zero-width/variation-selector noise inside removeDiacritics for reliable Vietnamese search', () => {
    expect(removeDiacritics('H\u200bọp\ufe0f \u202ebáo\u00ad giá\u2066 ĐẶC BIỆT\u2069')).toBe(
      'hop bao gia dac biet',
    );
    expect(removeDiacritics('Đề xuất\u{e0100} \ud83d kế hoạch'.normalize('NFD'))).toBe(
      'de xuat ke hoach',
    );
    expect(removeDiacritics('\u200b\u202e\ufe0f\ud800')).toBe('');
  });
});

describe('Slice 3z hardening: explicit viewer, member, and offline RBAC gates across all 8 actions', () => {
  const validSettings = makeValidSettings();
  const validSections = [makeValidSection()];

  async function invokeAll8(
    deps: { client: any; isOffline: boolean; onKernelError: () => void },
    role: OrgRole,
  ) {
    return [
      await loadOrgSettingsGovernance(deps, { role }),
      await loadOrgAdminTemplates(deps, { role }),
      await setOrgSettings(deps, { role, settings: validSettings }),
      await setOrgConsentPolicy(deps, { role, policy: 'strict' }),
      await setOrgMinutesEsign(deps, { role, enabled: true }),
      await createOrgTemplate(deps, { role, name: 'Mẫu họp', sections: validSections }),
      await updateOrgTemplate(deps, {
        role,
        templateId: VALID_UUID_1,
        name: 'Mẫu họp',
        sections: [{ key: 's1', ...makeValidSection() }],
      }),
      await archiveOrgTemplate(deps, { role, templateId: VALID_UUID_1 }),
    ];
  }

  it('returns viewer with zero RPCs for role=viewer across all 8 actions', async () => {
    const { client, expectZeroRpcs } = createSpyClient();
    const outcomes = await invokeAll8({ client, isOffline: false, onKernelError: () => {} }, 'viewer');
    for (const outcome of outcomes) {
      expect(outcome).toEqual({ ok: false, reason: 'viewer' });
    }
    expectZeroRpcs();
  });

  it('returns auth with zero RPCs for role=member across all 8 actions', async () => {
    const { client, expectZeroRpcs } = createSpyClient();
    const outcomes = await invokeAll8({ client, isOffline: false, onKernelError: () => {} }, 'member');
    for (const outcome of outcomes) {
      expect(outcome).toEqual({ ok: false, reason: 'auth' });
    }
    expectZeroRpcs();
  });

  it('returns offline with zero RPCs when isOffline=true across all 8 actions', async () => {
    const { client, expectZeroRpcs } = createSpyClient();
    const outcomes = await invokeAll8({ client, isOffline: true, onKernelError: () => {} }, 'owner');
    for (const outcome of outcomes) {
      expect(outcome).toEqual({ ok: false, reason: 'offline' });
    }
    expectZeroRpcs();
  });

  it('permits owner and admin roles across all 8 actions', async () => {
    for (const role of ['owner', 'admin'] as const) {
      const { client } = createSpyClient();
      const outcomes = await invokeAll8({ client, isOffline: false, onKernelError: () => {} }, role);
      for (const outcome of outcomes) {
        expect(outcome.ok).toBe(true);
      }
    }
  });
});

describe('Slice 3z hardening: strict client-side input validation with zero RPC dispatch', () => {
  it('validates setOrgSettings fail-closed and normalizes -0 / strips extra keys', async () => {
    const { client, spies, expectZeroRpcs } = createSpyClient();
    const deps = { client, isOffline: false, onKernelError: () => {} };

    const invalidSettingsList: unknown[] = [
      null,
      undefined,
      {},
      { audioRetentionDays: Number.NaN, videoRetentionDays: 7, textRetentionDays: 90 },
      { audioRetentionDays: 14, videoRetentionDays: 7, textRetentionDays: 90 },
      { audioRetentionDays: 30, videoRetentionDays: 14, textRetentionDays: 90 },
      { audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: 180 },
      { audioRetentionDays: 0, videoRetentionDays: 30, textRetentionDays: 90 },
      { audioRetentionDays: 7, videoRetentionDays: 30, textRetentionDays: 90 },
    ];
    for (const bad of invalidSettingsList) {
      const res = await setOrgSettings(deps, { role: 'admin', settings: bad as any });
      expect(res).toEqual({ ok: false, reason: 'invalid-input' });
    }
    expectZeroRpcs();

    // Valid input normalizes -0 to +0 and strips extra keys.
    spies.settingsSet.mockResolvedValueOnce({
      audioRetentionDays: 0,
      videoRetentionDays: 7,
      textRetentionDays: 0,
    });
    const okRes = await setOrgSettings(deps, {
      role: 'owner',
      settings: { audioRetentionDays: -0, videoRetentionDays: 7, textRetentionDays: -0, extra: true } as any,
    });
    expect(okRes).toEqual({
      ok: true,
      value: { audioRetentionDays: 0, videoRetentionDays: 7, textRetentionDays: 0 },
    });
    expect(spies.settingsSet).toHaveBeenCalledTimes(1);
    const sent = spies.settingsSet.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(sent).toBeDefined();
    expect(Object.is(sent?.audioRetentionDays, 0)).toBe(true);
    expect(Object.is(sent?.textRetentionDays, 0)).toBe(true);
    expect(sent !== undefined && 'extra' in sent).toBe(false);
  });

  it('validates setOrgConsentPolicy and setOrgMinutesEsign fail-closed', async () => {
    const { client, expectZeroRpcs } = createSpyClient();
    const deps = { client, isOffline: false, onKernelError: () => {} };

    for (const badPolicy of ['', 'STRICT', ' standard ', 'custom', null, undefined, 1, {}]) {
      expect(buildOrgConsentPolicyPayload(badPolicy)).toEqual({ ok: false, reason: 'invalid-input' });
      const res = await setOrgConsentPolicy(deps, { role: 'admin', policy: badPolicy as any });
      expect(res).toEqual({ ok: false, reason: 'invalid-input' });
    }
    for (const badEnabled of ['true', 'false', 1, 0, null, undefined, {}]) {
      expect(buildOrgMinutesEsignPayload(badEnabled)).toEqual({ ok: false, reason: 'invalid-input' });
      const res = await setOrgMinutesEsign(deps, { role: 'admin', enabled: badEnabled as any });
      expect(res).toEqual({ ok: false, reason: 'invalid-input' });
    }
    expectZeroRpcs();
  });

  it('validates createOrgTemplate strictly (NFC name, section count/bounds, duplicate titles, no client keys)', async () => {
    const { client, spies, expectZeroRpcs } = createSpyClient();
    const deps = { client, isOffline: false, onKernelError: () => {} };

    const invalidCases: Array<{ name: unknown; sections: unknown }> = [
      { name: '', sections: [makeValidSection()] },
      { name: '  \u200b\ufe0f\u202e ', sections: [makeValidSection()] },
      { name: 'a'.repeat(TEMPLATE_NAME_MAX + 1), sections: [makeValidSection()] },
      // 79 ASCII + 1 astral emoji = 81 UTF-16 units (> TEMPLATE_NAME_MAX under kernel-contract zClean).
      { name: `${'a'.repeat(TEMPLATE_NAME_MAX - 1)}😀`, sections: [makeValidSection()] },
      { name: null, sections: [makeValidSection()] },
      { name: 'Valid', sections: [] },
      { name: 'Valid', sections: null },
      {
        name: 'Valid',
        sections: Array.from({ length: SECTIONS_MAX + 1 }, (_, i) => makeValidSection(`Mục ${i + 1}`)),
      },
      { name: 'Valid', sections: [makeValidSection('', 'hint')] },
      { name: 'Valid', sections: [makeValidSection('\u200b\ufe0f', 'hint')] },
      { name: 'Valid', sections: [makeValidSection('a'.repeat(SECTION_TITLE_MAX + 1), 'hint')] },
      { name: 'Valid', sections: [makeValidSection('Mục 1', 'h'.repeat(SECTION_HINT_MAX + 1))] },
      { name: 'Valid', sections: [{ title: 'Mục 1', hint: 123 }] },
      { name: 'Valid', sections: [null] },
      // Duplicate titles across case / NFD / variation selectors.
      {
        name: 'Valid',
        sections: [
          makeValidSection('Quyết định'.normalize('NFC')),
          makeValidSection('QUYẾT ĐỊNH\ufe0f'.normalize('NFD')),
        ],
      },
      // Client-supplied keys must be rejected on create.
      { name: 'Valid', sections: [{ key: 's1', title: 'Mục 1', hint: '' }] },
      { name: 'Valid', sections: [{ key: '', title: 'Mục 1', hint: '' }] },
    ];

    for (const c of invalidCases) {
      const res = await createOrgTemplate(deps, {
        role: 'admin',
        name: c.name as any,
        sections: c.sections as any,
      });
      expect(res).toEqual({ ok: false, reason: 'invalid-input' });
    }
    expectZeroRpcs();

    // Valid NFD input is normalized to NFC and cleaned before RPC dispatch (no key property sent).
    const nfdName = `${'ọ'.normalize('NFD').repeat(TEMPLATE_NAME_MAX)}`;
    const resOk = await createOrgTemplate(deps, {
      role: 'admin',
      name: ` \u202e${nfdName}\ufe0f `,
      sections: [
        {
          title: 'Quyết định\ufe0f'.normalize('NFD'),
          hint: 'Ghi \u200brõ\r\nngười phụ trách',
          extra: 'ignored',
        } as any,
      ],
    });
    expect(resOk).toEqual({ ok: true, value: { templateId: VALID_UUID_1 } });
    expect(spies.templateCreate).toHaveBeenCalledTimes(1);
    const sent = spies.templateCreate.mock.calls[0]?.[0] as
      | { name: string; sections: Array<Record<string, unknown>> }
      | undefined;
    expect(sent).toBeDefined();
    expect(sent?.name).toBe('ọ'.repeat(TEMPLATE_NAME_MAX));
    expect(sent?.sections).toEqual([{ title: 'Quyết định', hint: 'Ghi rõ người phụ trách' }]);
    expect(sent?.sections[0] !== undefined && 'key' in sent.sections[0]).toBe(false);
    expect(sent?.sections[0] !== undefined && 'extra' in sent.sections[0]).toBe(false);
  });

  it('validates updateOrgTemplate and archiveOrgTemplate UUIDs, section keys, and duplicate keys', async () => {
    const { client, spies, expectZeroRpcs } = createSpyClient();
    const deps = { client, isOffline: false, onKernelError: () => {} };

    for (const badId of ['', '123', 'not-a-uuid', `\n${VALID_UUID_1}`, null, undefined]) {
      expect(buildOrgTemplateArchivePayload(badId)).toEqual({ ok: false, reason: 'invalid-input' });
      const resArchive = await archiveOrgTemplate(deps, { role: 'admin', templateId: badId as any });
      expect(resArchive).toEqual({ ok: false, reason: 'invalid-input' });

      const resUpdate = await updateOrgTemplate(deps, {
        role: 'admin',
        templateId: badId as any,
        name: 'Valid',
        sections: [makeValidSection()],
      });
      expect(resUpdate).toEqual({ ok: false, reason: 'invalid-input' });
    }

    // Duplicate keys and invalid key formats on update are rejected locally.
    const invalidKeyCases: unknown[] = [
      [
        { key: 's1', title: 'Mục 1', hint: '' },
        { key: 's1', title: 'Mục 2', hint: '' },
      ],
      [{ key: 'S1', title: 'Mục 1', hint: '' }],
      [{ key: '1abc', title: 'Mục 1', hint: '' }],
      [{ key: 'bad-key', title: 'Mục 1', hint: '' }],
      [{ key: `a${'b'.repeat(32)}`, title: 'Mục 1', hint: '' }],
      [{ key: 123, title: 'Mục 1', hint: '' }],
    ];
    for (const sections of invalidKeyCases) {
      const res = await updateOrgTemplate(deps, {
        role: 'admin',
        templateId: VALID_UUID_1,
        name: 'Valid',
        sections: sections as any,
      });
      expect(res).toEqual({ ok: false, reason: 'invalid-input' });
    }
    expectZeroRpcs();

    // Valid update with one keyed existing section and one new unkeyed section succeeds.
    const okUpdate = await updateOrgTemplate(deps, {
      role: 'owner',
      templateId: VALID_UUID_1,
      name: '  Mẫu cập nhật  ',
      sections: [
        { key: 's1', title: 'Nội dung', hint: '' },
        { title: 'Hành động', hint: 'Ai làm gì' },
      ],
    });
    expect(okUpdate).toEqual({ ok: true, value: { ok: true } });
    expect(spies.templateUpdate).toHaveBeenCalledWith({
      templateId: VALID_UUID_1,
      name: 'Mẫu cập nhật',
      sections: [
        { key: 's1', title: 'Nội dung', hint: '' },
        { title: 'Hành động', hint: 'Ai làm gì' },
      ],
    });
  });

  it('verifies direct payload builder helpers return invalid-input on nullish containers', () => {
    expect(buildOrgSettingsPayload(null)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(buildOrgTemplateCreatePayload(null as any)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(buildOrgTemplateUpdatePayload(null as any)).toEqual({ ok: false, reason: 'invalid-input' });
  });
});

describe('Slice 3z hardening: strict RPC response sanitization across all 8 actions', () => {
  it('refuses malformed responses in loadOrgSettingsGovernance without throwing', async () => {
    const cases = [
      { settings: null, consent: { policy: 'standard' }, esign: { enabled: false } },
      {
        settings: { audioRetentionDays: 0, videoRetentionDays: 30, textRetentionDays: 0 },
        consent: { policy: 'standard' },
        esign: { enabled: false },
      },
      {
        settings: { audioRetentionDays: 14, videoRetentionDays: 7, textRetentionDays: 90 },
        consent: { policy: 'standard' },
        esign: { enabled: false },
      },
      { settings: makeValidSettings(), consent: null, esign: { enabled: false } },
      { settings: makeValidSettings(), consent: { policy: 'invalid' }, esign: { enabled: false } },
      { settings: makeValidSettings(), consent: { policy: 'strict' }, esign: null },
      { settings: makeValidSettings(), consent: { policy: 'strict' }, esign: { enabled: 'yes' } },
    ];

    for (const c of cases) {
      const { client, spies } = createSpyClient();
      spies.settingsGet.mockResolvedValueOnce(c.settings as any);
      spies.consentGet.mockResolvedValueOnce(c.consent as any);
      spies.esignGet.mockResolvedValueOnce(c.esign as any);
      const res = await loadOrgSettingsGovernance(
        { client, isOffline: false, onKernelError: () => {} },
        { role: 'admin' },
      );
      expect(res).toEqual({ ok: false, reason: 'refused' });
    }
  });

  it('refuses malformed responses in loadOrgAdminTemplates and accepts clean empty or valid lists', async () => {
    const badResponses: unknown[] = [
      null,
      undefined,
      {},
      { templates: 'not-array' },
      { templates: [null] },
      { templates: [makeValidTemplateView({ id: 'not-a-uuid' })] },
      {
        templates: [
          makeValidTemplateView({ id: VALID_UUID_1 }),
          makeValidTemplateView({ id: VALID_UUID_1.toUpperCase() }),
        ],
      },
      { templates: [makeValidTemplateView({ name: '   \u200b ' })] },
      { templates: [makeValidTemplateView({ name: 'a'.repeat(TEMPLATE_NAME_MAX + 1) })] },
      { templates: [makeValidTemplateView({ archived: 'false' })] },
      { templates: [makeValidTemplateView({ createdAt: '' })] },
      { templates: [makeValidTemplateView({ createdAt: `${VALID_ISO}\u2028` })] },
      { templates: [makeValidTemplateView({ updatedAt: `${VALID_ISO}\u202e` })] },
      { templates: [makeValidTemplateView({ updatedAt: `${VALID_ISO}\u2029` })] },
      { templates: [makeValidTemplateView({ sections: null })] },
      { templates: [makeValidTemplateView({ sections: [] })] },
      {
        templates: [
          makeValidTemplateView({
            sections: Array.from({ length: SECTIONS_MAX + 1 }, (_, i) => ({
              key: `s${i + 1}`,
              title: `Mục ${i + 1}`,
              hint: '',
            })),
          }),
        ],
      },
      {
        templates: [
          makeValidTemplateView({
            sections: [{ key: 'INVALID', title: 'Mục 1', hint: '' }],
          }),
        ],
      },
      {
        templates: [
          makeValidTemplateView({
            sections: [
              { key: 's1', title: 'Mục 1', hint: '' },
              { key: 's1', title: 'Mục 2', hint: '' },
            ],
          }),
        ],
      },
      {
        templates: [
          makeValidTemplateView({
            sections: [{ key: 's1', title: '', hint: '' }],
          }),
        ],
      },
      {
        templates: [
          makeValidTemplateView({
            sections: [{ key: 's1', title: 'Mục 1', hint: 'h'.repeat(SECTION_HINT_MAX + 1) }],
          }),
        ],
      },
    ];

    for (const bad of badResponses) {
      expect(sanitizeOrgAdminTemplates(bad)).toBeNull();
      const { client, spies } = createSpyClient();
      spies.templateList.mockResolvedValueOnce(bad as any);
      const res = await loadOrgAdminTemplates(
        { client, isOffline: false, onKernelError: () => {} },
        { role: 'admin' },
      );
      expect(res).toEqual({ ok: false, reason: 'refused' });
    }

    // Empty templates list is valid.
    const { client, spies } = createSpyClient();
    spies.templateList.mockResolvedValueOnce({ templates: [] });
    const emptyRes = await loadOrgAdminTemplates(
      { client, isOffline: false, onKernelError: () => {} },
      { role: 'admin' },
    );
    expect(emptyRes).toEqual({ ok: true, value: { templates: [] } });
  });

  it('refuses malformed responses in setOrgSettings, setOrgConsentPolicy, and setOrgMinutesEsign', async () => {
    const { client, spies } = createSpyClient();
    const deps = { client, isOffline: false, onKernelError: () => {} };

    spies.settingsSet.mockResolvedValueOnce(null as any);
    expect(await setOrgSettings(deps, { role: 'admin', settings: makeValidSettings() })).toEqual({
      ok: false,
      reason: 'refused',
    });

    spies.consentSet.mockResolvedValueOnce({ policy: 'broken' } as any);
    expect(await setOrgConsentPolicy(deps, { role: 'admin', policy: 'strict' })).toEqual({
      ok: false,
      reason: 'refused',
    });

    spies.esignSet.mockResolvedValueOnce({ enabled: 1 } as any);
    expect(await setOrgMinutesEsign(deps, { role: 'admin', enabled: true })).toEqual({
      ok: false,
      reason: 'refused',
    });
  });

  it('refuses malformed, non-UUID, mismatched-ID, or wrong-archived responses in template mutations', async () => {
    const { client, spies } = createSpyClient();
    const deps = { client, isOffline: false, onKernelError: () => {} };

    // createOrgTemplate
    for (const bad of [null, {}, { templateId: '123', archived: false }, { templateId: VALID_UUID_1 }, { templateId: VALID_UUID_1, archived: true }]) {
      expect(sanitizeOrgTemplateCreated(bad)).toBeNull();
      spies.templateCreate.mockResolvedValueOnce(bad as any);
      const res = await createOrgTemplate(deps, {
        role: 'admin',
        name: 'Mẫu',
        sections: [makeValidSection()],
      });
      expect(res).toEqual({ ok: false, reason: 'refused' });
    }

    // updateOrgTemplate
    for (const bad of [
      null,
      {},
      { templateId: '123', archived: false },
      { templateId: VALID_UUID_2, archived: false },
      { templateId: VALID_UUID_1, archived: true },
      { templateId: VALID_UUID_1 },
    ]) {
      expect(sanitizeOrgTemplateMutationDone(bad, VALID_UUID_1, false)).toBeNull();
      spies.templateUpdate.mockResolvedValueOnce(bad as any);
      const res = await updateOrgTemplate(deps, {
        role: 'admin',
        templateId: VALID_UUID_1,
        name: 'Mẫu',
        sections: [{ key: 's1', ...makeValidSection() }],
      });
      expect(res).toEqual({ ok: false, reason: 'refused' });
    }

    // archiveOrgTemplate
    for (const bad of [
      null,
      {},
      { templateId: '123', archived: true },
      { templateId: VALID_UUID_2, archived: true },
      { templateId: VALID_UUID_1, archived: false },
      { templateId: VALID_UUID_1 },
    ]) {
      expect(sanitizeOrgTemplateMutationDone(bad, VALID_UUID_1, true)).toBeNull();
      spies.templateArchive.mockResolvedValueOnce(bad as any);
      const res = await archiveOrgTemplate(deps, {
        role: 'admin',
        templateId: VALID_UUID_1,
      });
      expect(res).toEqual({ ok: false, reason: 'refused' });
    }
  });

  it('verifies direct response sanitizers on primitive/null inputs', () => {
    expect(sanitizeMeetingSettings(null)).toBeNull();
    expect(sanitizeMeetingConsentPolicy(null)).toBeNull();
    expect(sanitizeMeetingMinutesEsign(null)).toBeNull();
  });
});

describe('Slice 3z hardening: hygiene and scope invariants', () => {
  it('contains zero em dashes and zero @ludy/kernel-contract imports in slice3z-model.ts', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const modelSrc = readFileSync(join(mobileRoot, 'src/screens/meetings/slice3z-model.ts'), 'utf8');
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    expect(modelSrc).not.toContain(forbiddenContract);
    expect(modelSrc).not.toContain('\u2014');
  });
});
